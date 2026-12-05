import { describe, expect, it } from "vitest";
import {
  NPM_MIRROR_DEFAULT,
  NPM_MIRROR_INHERIT,
  NPM_MIRROR_PRESETS,
  npmMirrorChoices,
  npmMirrorLabel,
} from "./npmMirror";

const t = (zh: string) => zh;

describe("npm 镜像源", () => {
  // 默认必须是阿里云：老配置没这个字段时后端也回落到它，界面不能显示成别的。
  it("默认镜像是阿里云且排在第一位", () => {
    expect(NPM_MIRROR_DEFAULT).toBe("https://registry.npmmirror.com");
    expect(NPM_MIRROR_PRESETS[0]).toBe(NPM_MIRROR_DEFAULT);
  });

  // 「不指定」是逃生口，排在最后：默认值不该是「什么都不做」。
  it("「不指定」排在预置项最后", () => {
    const list = npmMirrorChoices(NPM_MIRROR_DEFAULT);
    expect(list[0]).toBe(NPM_MIRROR_DEFAULT);
    expect(list[list.length - 1]).toBe(NPM_MIRROR_INHERIT);
  });

  // 手改配置填了私有 registry：下拉必须能显示它，否则触发器一片空白，
  // 用户随手一选就把私有源覆盖成公共镜像。
  it("自定义地址补到列表最前", () => {
    const list = npmMirrorChoices("https://npm.example.com/internal");
    expect(list[0]).toBe("https://npm.example.com/internal");
    expect(list).toContain(NPM_MIRROR_DEFAULT);
    expect(list[list.length - 1]).toBe(NPM_MIRROR_INHERIT);
  });

  it("文案：预置项有人话名字，认不出的地址原样显示", () => {
    expect(npmMirrorLabel(NPM_MIRROR_DEFAULT, t)).toBe("阿里云镜像");
    expect(npmMirrorLabel("https://registry.npmjs.org", t)).toBe("官方 npm registry");
    expect(npmMirrorLabel(NPM_MIRROR_INHERIT, t)).toContain("跟随 npm 配置");
    expect(npmMirrorLabel("https://npm.example.com/internal", t)).toBe("https://npm.example.com/internal");
  });
});
