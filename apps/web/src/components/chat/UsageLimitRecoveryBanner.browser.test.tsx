import { RunId } from "@t3tools/contracts/baseSchemas";
import { CHATGPT_USAGE_LIMIT_CODE } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

function Harness(props: { errorCode: string | null; onBorrowFromFriend?: () => void }) {
  const item = useUsageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: props.errorCode,
    resetAt: null,
    stoppedAt: "2026-12-17T00:00:00.000Z",
    settled: false,
    requestPending: false,
    isRetry: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "locale",
    onChange: async () => {},
    ...(props.onBorrowFromFriend ? { onBorrowFromFriend: props.onBorrowFromFriend } : {}),
  });
  return (
    <div>
      <span>{item?.title}</span>
      {item?.actions}
    </div>
  );
}

describe("useUsageLimitRecoveryBannerItem borrow action", () => {
  it.each([
    { label: "a provider limit", errorCode: null },
    { label: "a ChatGPT limit", errorCode: CHATGPT_USAGE_LIMIT_CODE },
  ])("offers to borrow from a friend on $label", async ({ errorCode }) => {
    const onBorrowFromFriend = vi.fn();
    await using _screen = await render(
      <Harness errorCode={errorCode} onBorrowFromFriend={onBorrowFromFriend} />,
    );
    await page.getByRole("button", { name: "Borrow from friend" }).click();
    expect(onBorrowFromFriend).toHaveBeenCalledOnce();
  });

  it("leaves the action out without a lender to borrow from", async () => {
    await using _screen = await render(<Harness errorCode={null} />);
    await expect.element(page.getByText("Usage limit reached")).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Borrow from friend" }))
      .not.toBeInTheDocument();
  });
});
