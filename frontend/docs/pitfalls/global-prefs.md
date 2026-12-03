# 凭据、文案与全局偏好

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 5、7、8）。每一条都已在代码里修好——**别改回去**。

5. **凭据只存 localStorage**（键名 `ccweb-token`；存的是登录会话令牌或环境变量令牌，
   绝不存访问密码），并通过 `?token=` 传给 WS（浏览器限制，无法设头）。
   鉴权页必须先用 `loginAccess` 换令牌再写入：直接把输入存下再刷新，输错只会看到
   「无法连接服务」；密码本身也不能当 Bearer 用（后端只认会话令牌）。

7. 用户可见文案走 `useT()`：`t("中文", "English")`；默认中文，测试未挂 Provider 时也是中文。
   新增文案不要只写中文。
7.1 **自定义的 `:hover` 规则要包 `@media (hover: hover)`**（`styles.css` 的 `.side-row:hover`
    已经这么做）：触摸屏点一下之后 `:hover` 会一直挂在那一行上，背景停在「悬停」态，
    直到点别处才消——看起来像选中了。Tailwind v4 的 `hover:` 变体默认已经包了这个媒体
    查询，手写的 CSS 不会，新增时自己补。


8. 主题由 `<html data-theme="light|dark">` 决定，Tailwind 的 `dark:` 已绑定该属性；
   禁止再用 `@media (prefers-color-scheme: dark)` 覆盖设计令牌。
   **主题偏好只存浏览器**（`ccweb-theme-pref`，`lib/theme.ts` 的 `themePreference` /
   `setThemePreference`），不进 `settings.json`：设置页切主题不调后端，`applyPreferences`
   也绝不读 `settings.theme`。`index.html` 的启动脚本读同一份缓存，避免闪白。
