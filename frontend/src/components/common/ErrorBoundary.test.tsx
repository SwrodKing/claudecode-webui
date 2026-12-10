import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

function Boom(): never {
  throw new Error("渲染炸了");
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("组件抛错时显示兜底页，而不是整页空白", () => {
  // React 会把错误打到 console.error；这个用例本身就期望它发生。
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );

  expect(screen.getByText("界面出错了")).toBeInTheDocument();
  expect(screen.getByText(/渲染炸了/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "重新加载" })).toBeInTheDocument();
});

it("正常渲染时不接管界面", () => {
  render(
    <ErrorBoundary>
      <p>内容</p>
    </ErrorBoundary>,
  );
  expect(screen.getByText("内容")).toBeInTheDocument();
  expect(screen.queryByText("界面出错了")).toBeNull();
});

/**
 * 「清除本地设置」这一颗按钮**必须真能清掉本应用的设置**。
 *
 * 这条用例是补的：原先只测了兜底页画得出来，没人点过按钮。重命名只改了一半
 * （前缀是旧的 `ccweb-`、豁免却是新的 `ccweb2-token`）时，按钮看着正常、点了也
 * 会重载，只是除不掉任何一条当前设置——表象是「清了还是会出错」，排查时最费时。
 */
it("清除本地设置：清掉 ccweb2-* 全部键，但保留令牌", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // 重载是 jsdom 里唯一会炸的一步（它不支持导航），拦掉即可。
  const reload = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, reload },
  });

  localStorage.setItem("ccweb2-token", "tok-1");
  localStorage.setItem("ccweb2-theme-pref", "dark");
  localStorage.setItem("ccweb2-drafts", "{}");
  localStorage.setItem("ccweb-sidebar-view", "{}"); // 旧版残留：属另一个应用，不连坐
  localStorage.setItem("other-app", "留着");

  render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );
  fireEvent.click(screen.getByRole("button", { name: "清除本地设置并重载" }));

  expect(localStorage.getItem("ccweb2-theme-pref")).toBeNull();
  expect(localStorage.getItem("ccweb2-drafts")).toBeNull();
  // 令牌是唯一豁免：清了它等于把人踢回登录页。
  expect(localStorage.getItem("ccweb2-token")).toBe("tok-1");
  // 别的应用/别的代号的键不该被本应用连坐（旧版残留、其他应用共用同一台设备）。
  expect(localStorage.getItem("ccweb-sidebar-view")).toBe("{}");
  expect(localStorage.getItem("other-app")).toBe("留着");
  expect(reload).toHaveBeenCalled();
});
