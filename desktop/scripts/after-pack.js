const { execFileSync } = require("child_process");
const path = require("path");

/**
 * electron-builder afterPack hook:
 * 在未配置 Apple Developer 签名证书（CSC_IDENTITY_AUTO_DISCOVERY=false）时，
 * 避免保留预编译 Electron 的断裂签名导致 macOS 15+ Apple Silicon 报「已损坏」。
 * 对打包产物统一做一次整包 ad-hoc 签名，保证 codesign --verify --deep --strict 通过。
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") {
    return;
  }
  const hasRealCert =
    Boolean(process.env.CSC_LINK) &&
    process.env.CSC_IDENTITY_AUTO_DISCOVERY !== "false";
  if (hasRealCert) {
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  console.log(`[afterPack] Performing deep ad-hoc codesign on ${appPath} ...`);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "inherit",
  });
  execFileSync(
    "codesign",
    ["--verify", "--deep", "--strict", "--verbose=1", appPath],
    { stdio: "inherit" }
  );
};
