// 在 Mac 上替程式做臨時簽章，Apple 晶片的 Mac 才能開啟沒有付費簽章的程式
const { execSync } = require('child_process');
exports.default = async ctx => {
  if (ctx.electronPlatformName !== 'darwin') return;
  const app = `${ctx.appOutDir}/${ctx.packager.appInfo.productFilename}.app`;
  execSync(`codesign --force --deep --sign - "${app}"`, { stdio: 'inherit' });
};
