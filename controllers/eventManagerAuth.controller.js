const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { EventManager, AdminLog } = require('../models');

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const MANAGER_JWT_EXPIRE = process.env.EVENT_MANAGER_JWT_EXPIRE || '12h';

const generateEventManagerToken = (manager) => {
  return jwt.sign(
    {
      id: manager.id,
      type: 'event_manager',
      tokenVersion: manager.tokenVersion
    },
    process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284',
    { expiresIn: MANAGER_JWT_EXPIRE }
  );
};

// Optional helper to safely sync assigned events once the Event model exists (Phase 3)
async function syncManagerEventAssignments(managerId, assignedEventIds) {
  if (!Array.isArray(assignedEventIds) || !mongoose.models.Event) {
    return;
  }
  const Event = mongoose.models.Event;
  const cleanIds = [...new Set(assignedEventIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map(String))];

  await Event.updateMany(
    { assignedManagers: managerId, _id: { $nin: cleanIds } },
    { $pull: { assignedManagers: managerId } }
  );

  if (cleanIds.length > 0) {
    await Event.updateMany(
      { _id: { $in: cleanIds } },
      { $addToSet: { assignedManagers: managerId } }
    );
  }
}

async function attachAssignedEvents(managers) {
  if (!mongoose.models.Event) {
    return managers.map((m) => ({
      ...(m.toJSON ? m.toJSON() : m),
      assignedEvents: []
    }));
  }

  const Event = mongoose.models.Event;
  const managerIds = managers.map((m) => m._id);
  const events = await Event.find({ assignedManagers: { $in: managerIds } })
    .select('name status eventDate assignedManagers')
    .lean();

  const mapByManager = new Map();
  for (const ev of events) {
    for (const mId of ev.assignedManagers || []) {
      const key = String(mId);
      if (!mapByManager.has(key)) mapByManager.set(key, []);
      mapByManager.get(key).push({
        id: String(ev._id),
        name: ev.name,
        status: ev.status,
        eventDate: ev.eventDate
      });
    }
  }

  return managers.map((m) => {
    const obj = m.toJSON ? m.toJSON() : m;
    return {
      ...obj,
      assignedEvents: mapByManager.get(String(obj.id)) || []
    };
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// PORTAL AUTHENTICATION ENDPOINTS (/api/event-portal)
// ═════════════════════════════════════════════════════════════════════════════

// @desc    Event Manager login (username or email + password)
// @route   POST /api/event-portal/login
// @access  Public (rate-limited)
const loginEventManager = async (req, res, next) => {
  try {
    const identifier = (req.body.identifier || req.body.username || req.body.email || '').trim().toLowerCase();
    const password = req.body.password;

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        error: 'Username or email and password are required.'
      });
    }

    const manager = await EventManager.findOne({
      $or: [{ username: identifier }, { email: identifier }]
    });

    if (!manager) {
      return res.status(401).json({
        success: false,
        error: 'Invalid credentials.'
      });
    }

    if (!manager.status) {
      return res.status(403).json({
        success: false,
        error: 'This Event Manager account is deactivated. Please contact an administrator.'
      });
    }

    if (manager.isLocked()) {
      const minutesLeft = Math.max(1, Math.ceil((manager.lockUntil.getTime() - Date.now()) / 60000));
      return res.status(423).json({
        success: false,
        error: `Account temporarily locked due to multiple failed login attempts. Try again in ${minutesLeft} minute(s).`
      });
    }

    const isMatch = await manager.comparePassword(String(password));
    if (!isMatch) {
      manager.failedLoginAttempts = (manager.failedLoginAttempts || 0) + 1;
      if (manager.failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
        manager.lockUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
      }
      await manager.save();

      return res.status(401).json({
        success: false,
        error: manager.isLocked()
          ? 'Too many failed login attempts. Account locked for 15 minutes.'
          : 'Invalid credentials.'
      });
    }

    // Reset failed counters and record login timestamp
    manager.failedLoginAttempts = 0;
    manager.lockUntil = null;
    manager.lastLoginAt = new Date();
    await manager.save();

    const token = generateEventManagerToken(manager);

    res.json({
      success: true,
      token,
      manager: {
        id: manager.id,
        name: manager.name,
        username: manager.username,
        email: manager.email,
        status: manager.status,
        lastLoginAt: manager.lastLoginAt
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get authenticated Event Manager profile
// @route   GET /api/event-portal/me
// @access  Private (Event Manager)
const getEventManagerProfile = async (req, res) => {
  res.json({
    success: true,
    manager: req.eventManager
  });
};

// @desc    Logout Event Manager (revokes active token via tokenVersion increment)
// @route   POST /api/event-portal/logout
// @access  Private (Event Manager)
const logoutEventManager = async (req, res, next) => {
  try {
    await EventManager.findByIdAndUpdate(req.eventManager.id, {
      $inc: { tokenVersion: 1 }
    });

    res.json({
      success: true,
      message: 'Logged out successfully.'
    });
  } catch (error) {
    next(error);
  }
};

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN MANAGEMENT ENDPOINTS (/api/event-managers)
// ═════════════════════════════════════════════════════════════════════════════

// @desc    List all Event Managers (Admin Settings -> Event Portal Access, or Event Management assignment)
// @route   GET /api/event-managers
// @access  Private (Superadmin, Manager)
const getEventManagers = async (req, res, next) => {
  try {
    const managers = await EventManager.find()
      .select('-password')
      .sort({ createdAt: -1 });

    const enriched = await attachAssignedEvents(managers);

    res.json({
      success: true,
      managers: enriched
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a new Event Manager account
// @route   POST /api/event-managers
// @access  Private (Superadmin)
const createEventManager = async (req, res, next) => {
  try {
    const { name, username, email, password, status, assignedEventIds } = req.body;

    if (!name || !username || !email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Name, username, email, and password are required.'
      });
    }

    if (String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters long.'
      });
    }

    const cleanUsername = String(username).trim().toLowerCase();
    const cleanEmail = String(email).trim().toLowerCase();

    const duplicate = await EventManager.findOne({
      $or: [{ username: cleanUsername }, { email: cleanEmail }]
    });

    if (duplicate) {
      return res.status(400).json({
        success: false,
        error: duplicate.username === cleanUsername
          ? `Username '${cleanUsername}' is already taken.`
          : `Email '${cleanEmail}' is already registered to an Event Manager.`
      });
    }

    const manager = await EventManager.create({
      name: String(name).trim(),
      username: cleanUsername,
      email: cleanEmail,
      password: String(password),
      status: status !== undefined ? Boolean(status) : true,
      createdBy: req.admin?.id || null,
      updatedBy: req.admin?.id || null
    });

    await syncManagerEventAssignments(manager._id, assignedEventIds);

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Created Event Manager account: ${manager.username} (${manager.email})`,
      entityType: 'event_manager',
      entityId: manager.id,
      ipAddress: req.ip
    });

    const [enriched] = await attachAssignedEvents([manager]);

    res.status(201).json({
      success: true,
      manager: enriched
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update Event Manager details (name, username, email, status, assigned events)
// @route   PUT /api/event-managers/:id
// @access  Private (Superadmin)
const updateEventManager = async (req, res, next) => {
  try {
    const manager = await EventManager.findById(req.params.id);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'Event Manager account not found.' });
    }

    const { name, username, email, status, assignedEventIds } = req.body;
    const changes = [];

    if (name !== undefined && String(name).trim() && String(name).trim() !== manager.name) {
      manager.name = String(name).trim();
      changes.push('name');
    }

    if (username !== undefined) {
      const cleanUsername = String(username).trim().toLowerCase();
      if (!cleanUsername) {
        return res.status(400).json({ success: false, error: 'Username cannot be empty.' });
      }
      if (cleanUsername !== manager.username) {
        const exists = await EventManager.findOne({ username: cleanUsername, _id: { $ne: manager._id } });
        if (exists) {
          return res.status(400).json({ success: false, error: `Username '${cleanUsername}' is already taken.` });
        }
        manager.username = cleanUsername;
        changes.push(`username -> ${cleanUsername}`);
      }
    }

    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (!cleanEmail) {
        return res.status(400).json({ success: false, error: 'Email cannot be empty.' });
      }
      if (cleanEmail !== manager.email) {
        const exists = await EventManager.findOne({ email: cleanEmail, _id: { $ne: manager._id } });
        if (exists) {
          return res.status(400).json({ success: false, error: `Email '${cleanEmail}' is already in use.` });
        }
        manager.email = cleanEmail;
        changes.push(`email -> ${cleanEmail}`);
      }
    }

    if (status !== undefined) {
      const nextStatus = Boolean(status);
      if (nextStatus !== manager.status) {
        manager.status = nextStatus;
        if (!nextStatus) {
          // Immediately revoke active sessions when deactivated
          manager.tokenVersion += 1;
        }
        changes.push(`status -> ${nextStatus ? 'active' : 'inactive'}`);
      }
    }

    manager.updatedBy = req.admin.id;
    await manager.save();

    if (Array.isArray(assignedEventIds)) {
      await syncManagerEventAssignments(manager._id, assignedEventIds);
      changes.push('assignedEvents');
    }

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Updated Event Manager ${manager.username}${changes.length ? ` (${changes.join(', ')})` : ''}`,
      entityType: 'event_manager',
      entityId: manager.id,
      ipAddress: req.ip
    });

    const [enriched] = await attachAssignedEvents([manager]);

    res.json({
      success: true,
      manager: enriched
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Reset / set a new password for an Event Manager & revoke active sessions
// @route   PUT /api/event-managers/:id/password
// @access  Private (Superadmin)
const resetEventManagerPassword = async (req, res, next) => {
  try {
    const { password } = req.body;
    if (!password || String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters long.'
      });
    }

    const manager = await EventManager.findById(req.params.id);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'Event Manager account not found.' });
    }

    manager.password = String(password);
    manager.tokenVersion += 1; // Revoke all active sessions immediately
    manager.failedLoginAttempts = 0;
    manager.lockUntil = null;
    manager.updatedBy = req.admin.id;
    await manager.save();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Reset password and revoked active sessions for Event Manager: ${manager.username}`,
      entityType: 'event_manager',
      entityId: manager.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'Password updated and existing manager sessions invalidated.'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Activate or deactivate Event Manager account immediately
// @route   PUT /api/event-managers/:id/status
// @access  Private (Superadmin)
const toggleEventManagerStatus = async (req, res, next) => {
  try {
    const manager = await EventManager.findById(req.params.id);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'Event Manager account not found.' });
    }

    const nextStatus = req.body.status !== undefined ? Boolean(req.body.status) : !manager.status;
    manager.status = nextStatus;
    if (!nextStatus) {
      manager.tokenVersion += 1; // Invalidate active sessions immediately
    }
    manager.updatedBy = req.admin.id;
    await manager.save();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `${nextStatus ? 'Activated' : 'Deactivated'} Event Manager account: ${manager.username}`,
      entityType: 'event_manager',
      entityId: manager.id,
      ipAddress: req.ip
    });

    const [enriched] = await attachAssignedEvents([manager]);

    res.json({
      success: true,
      message: `Event Manager account ${nextStatus ? 'activated' : 'deactivated'} successfully.`,
      manager: enriched
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  loginEventManager,
  getEventManagerProfile,
  logoutEventManager,
  getEventManagers,
  createEventManager,
  updateEventManager,
  resetEventManagerPassword,
  toggleEventManagerStatus
};
