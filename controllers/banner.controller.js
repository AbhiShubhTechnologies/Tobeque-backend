const { Banner, AdminLog } = require('../models');
const { deleteCloudinaryAsset } = require('../utils/cloudinary');

const parseBannerBool = (val, fallback) => {
  if (val === true || val === 'true') return true;
  if (val === false || val === 'false') return false;
  return fallback;
};

// @desc    Get List of Banners
// @route   GET /api/banners
// @access  Private
const getBanners = async (req, res, next) => {
  try {
    const banners = await Banner.find().sort({ sortOrder: 1 });
    res.json({
      success: true,
      banners
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create Banner
// @route   POST /api/banners
// @access  Private
const createBanner = async (req, res, next) => {
  try {
    const { title, subtitle, linkUrl, bannerLink, position, sortOrder, status, showOpacity } = req.body;
    const resolvedPosition = position || 'home_slider';

    let imageUrl = '';
    if (req.files && req.files.image && req.files.image[0]) {
      imageUrl = req.files.image[0].path;
    } else if (req.file) {
      imageUrl = req.file.path;
    }

    let mobileImageUrl = '';
    if (req.files && req.files.mobileImage && req.files.mobileImage[0]) {
      mobileImageUrl = req.files.mobileImage[0].path;
    }

    const banner = await Banner.create({
      title,
      subtitle,
      imageUrl,
      mobileImageUrl,
      linkUrl: linkUrl || '',
      bannerLink: bannerLink || '',
      position: resolvedPosition,
      sortOrder: sortOrder ? parseInt(sortOrder) : 0,
      showOpacity: parseBannerBool(showOpacity, resolvedPosition !== 'promo_bottom'),
      status: parseBannerBool(status, true)
    });

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Created new banner: ${banner.title || 'Untitled'}`,
      entityType: 'banner',
      entityId: banner.id,
      ipAddress: req.ip
    });

    res.status(201).json({
      success: true,
      banner
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update Banner
// @route   PUT /api/banners/:id
// @access  Private
const updateBanner = async (req, res, next) => {
  try {
    const banner = await Banner.findById(req.params.id);

    if (!banner) {
      return res.status(404).json({ success: false, error: 'Banner not found' });
    }

    const { title, subtitle, linkUrl, bannerLink, position, sortOrder, status, showOpacity, removeImage, removeMobileImage } = req.body;

    banner.title = title !== undefined ? title : banner.title;
    banner.subtitle = subtitle !== undefined ? subtitle : banner.subtitle;
    banner.linkUrl = linkUrl !== undefined ? linkUrl : banner.linkUrl;
    banner.bannerLink = bannerLink !== undefined ? bannerLink : banner.bannerLink;
    banner.position = position || banner.position;
    banner.sortOrder = sortOrder ? parseInt(sortOrder) : banner.sortOrder;
    banner.showOpacity = parseBannerBool(showOpacity, banner.showOpacity);
    banner.status = parseBannerBool(status, banner.status);

    if (removeImage === 'true' || removeImage === true) {
      if (banner.imageUrl) {
        await deleteCloudinaryAsset(banner.imageUrl);
        banner.imageUrl = '';
      }
    }

    if (removeMobileImage === 'true' || removeMobileImage === true) {
      if (banner.mobileImageUrl) {
        await deleteCloudinaryAsset(banner.mobileImageUrl);
        banner.mobileImageUrl = '';
      }
    }

    if (req.files && req.files.image && req.files.image[0]) {
      // Delete old image from Cloudinary before replacing
      if (banner.imageUrl) {
        await deleteCloudinaryAsset(banner.imageUrl);
      }
      banner.imageUrl = req.files.image[0].path;
    } else if (req.file) {
      if (banner.imageUrl) {
        await deleteCloudinaryAsset(banner.imageUrl);
      }
      banner.imageUrl = req.file.path;
    }

    if (req.files && req.files.mobileImage && req.files.mobileImage[0]) {
      if (banner.mobileImageUrl) {
        await deleteCloudinaryAsset(banner.mobileImageUrl);
      }
      banner.mobileImageUrl = req.files.mobileImage[0].path;
    }

    await banner.save();

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Updated banner: ${banner.title || 'Untitled'}`,
      entityType: 'banner',
      entityId: banner.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      banner
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete Banner
// @route   DELETE /api/banners/:id
// @access  Private
const deleteBanner = async (req, res, next) => {
  try {
    const banner = await Banner.findById(req.params.id);

    if (!banner) {
      return res.status(404).json({ success: false, error: 'Banner not found' });
    }

    const bannerTitle = banner.title || 'Untitled';
    const bannerId = banner.id;
    const bannerImageUrl = banner.imageUrl;
    const bannerMobileImageUrl = banner.mobileImageUrl;

    await banner.deleteOne();

    // Clean up image from Cloudinary
    if (bannerImageUrl) {
      await deleteCloudinaryAsset(bannerImageUrl);
    }
    if (bannerMobileImageUrl) {
      await deleteCloudinaryAsset(bannerMobileImageUrl);
    }

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Deleted banner: ${bannerTitle}`,
      entityType: 'banner',
      entityId: bannerId,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'Banner image deleted successfully'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Upload misc image (e.g., for push notifications)
// @route   POST /api/banners/upload-misc
// @access  Private
const uploadMiscImage = async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No image provided' });
    }
    
    res.status(200).json({
      success: true,
      url: req.file.path,
      imageUrl: req.file.path,
      path: req.file.path
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getBanners,
  createBanner,
  updateBanner,
  deleteBanner,
  uploadMiscImage
};
