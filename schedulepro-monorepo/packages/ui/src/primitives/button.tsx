import type { ButtonHTMLAttributes, PropsWithChildren } from "react";

export function Button(
  props: PropsWithChildren<ButtonHTMLAttributes<HTMLButtonElement>>
) {
  const { children, style, ...rest } = props;

  return (
    <button
      {...rest}
      style={{
        border: "1px solid #0f172a",
        borderRadius: 10,
        background: "#0f172a",
        color: "#ffffff",
        cursor: "pointer",
        padding: "0.7rem 1rem",
        ...style
      }}
    >
      {children}
    </button>
  );
}
