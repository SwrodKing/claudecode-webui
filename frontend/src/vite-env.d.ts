/// <reference types="vite/client" />

/**
 * 构建期注入的环境变量（`frontend/vite.config.ts` 读取它们）。
 *
 * vite.config.ts 是被 tsc 一起做类型检查的（tsconfig 的 `include` 里有它），而项目
 * 没装 `@types/node`，也没把 `"types": ["node"]` 打开——不加这一份声明，`process.env`
 * 在 `npm run build`（= `tsc --noEmit && vite build`）的第一步就会报 TS2591。
 *
 * 只声明真正用到的两个键，不引 whole `@types/node`：多一个类型包只是为了在构建脚本
 * 里读两个环境变量，还得跟 Node 版本对齐，不值得。
 */
declare const process: {
  env: {
    /** `1` = 取证版（不压缩 + sourcemap），由 `make diag` 设置。 */
    CCWEB_DIAG_BUILD?: string;
    /** 版本号，由 Makefile 的 `V` 传入（`make release V=1.2.3`）。 */
    CCWEB_VERSION?: string;
  };
};
