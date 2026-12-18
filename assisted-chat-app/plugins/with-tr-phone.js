const { withInfoPlist } = require('expo/config-plugins');

// The phone line (modules/tr-phone): "voip" lets a call push wake the app,
// "audio" keeps the call's sound going while the iPhone is locked.
const BACKGROUND_MODES = ['voip', 'audio'];

function withTrPhone(config) {
  return withInfoPlist(config, (next) => {
    const modes = Array.isArray(next.modResults.UIBackgroundModes) ? next.modResults.UIBackgroundModes : [];
    for (const mode of BACKGROUND_MODES) if (!modes.includes(mode)) modes.push(mode);
    next.modResults.UIBackgroundModes = modes;
    return next;
  });
}

module.exports = withTrPhone;
