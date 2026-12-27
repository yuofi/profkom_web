import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";

type Props = Omit<ComponentPropsWithoutRef<"input">, "value" | "defaultValue"> & {
  value: string;
};

export function UrlSearchInput({ value, ...props }: Props) {
  const ref = useRef<HTMLInputElement>(null);

  // Router updates can lag behind native input. Rewriting the same edit through
  // React moves the caret and breaks undo. Only apply navigation and filter resets.
  useLayoutEffect(() => {
    const input = ref.current;
    if (input && input.value !== value) input.value = value;
  }, [value]);

  return <input {...props} defaultValue={value} ref={ref} />;
}
