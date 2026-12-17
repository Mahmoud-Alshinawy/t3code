import type { ComponentProps } from "react";

/** Monochrome glyph for Agent-Lend peer-to-peer quota sharing. */
export function AgentLendIcon(props: ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="6.5" cy="7.5" r="2.75" />
      <circle cx="17.5" cy="16.5" r="2.75" />
      <path d="M9.5 7.5h5a3 3 0 0 1 3 3v3" />
      <path d="m14.75 5.25 2.25 2.25-2.25 2.25" />
      <path d="M14.5 16.5h-5a3 3 0 0 1-3-3v-3" />
      <path d="M9.25 18.75 7 16.5l2.25-2.25" />
    </svg>
  );
}
