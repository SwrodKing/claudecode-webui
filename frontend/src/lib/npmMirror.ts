// npm 镜像源的预置项：与后端 settings.NpmMirror* 常量一一对应。
//
// 这三条地址**只用于界面下拉**：后端存的是地址本身（不是「源标识」），所以
// 这里多一条少一条不会让已保存的配置失效——对不上的值会作为「自定义」项补进
// 下拉，而不是把当前设置显示成空白。

/** 默认镜像（阿里云）。老配置里没有这个字段时后端也回落到它。 */
export const NPM_MIRROR_DEFAULT = "https://registry.npmmirror.com";

/** 「不注入」：跟随 claude 子进程自己的 .npmrc 与 npm 默认源。是合法取值，不是空值。 */
export const NPM_MIRROR_INHERIT = "";

/** 预置镜像地址，顺序与后端一致。 */
export const NPM_MIRROR_PRESETS = [
  NPM_MIRROR_DEFAULT,
  "https://mirrors.cloud.tencent.com/npm",
  "https://repo.huaweicloud.com/repository/npm",
  "https://registry.npmjs.org",
];

/**
 * 下拉里要展示的取值列表：预置项 + 「不指定」+（必要时）当前这一个自定义值。
 *
 * 「不指定」排在最后而不是最前：它是逃生口，不是推荐项——默认值必须是阿里云。
 *
 * 手改 settings.json 填了私有 registry 时，下拉必须能显示它——否则触发器上是
 * 空白，用户会以为设置丢了，随手一选就把私有源覆盖成公共镜像。
 */
export function npmMirrorChoices(current: string): string[] {
  const base = [...NPM_MIRROR_PRESETS, NPM_MIRROR_INHERIT];
  if (current === NPM_MIRROR_INHERIT || NPM_MIRROR_PRESETS.includes(current)) return base;
  return [current, ...base];
}

/** 下拉里每一项的文案；认不出的地址原样显示（私有 registry 就是这样进来的）。 */
export function npmMirrorLabel(value: string, t: (zh: string, en: string) => string): string {
  switch (value) {
    case NPM_MIRROR_DEFAULT:
      return t("阿里云镜像", "Alibaba Cloud");
    case "https://mirrors.cloud.tencent.com/npm":
      return t("腾讯云镜像", "Tencent Cloud");
    case "https://repo.huaweicloud.com/repository/npm":
      return t("华为云镜像", "Huawei Cloud");
    case "https://registry.npmjs.org":
      return t("官方 npm registry", "Official npm registry");
    case NPM_MIRROR_INHERIT:
      return t("不指定（跟随 npm 配置）", "Inherit from npm config");
    default:
      return value;
  }
}
