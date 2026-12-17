// Shared floating action chrome; keep content and destructive actions native.
export const sparkChrome = { size: 54, gap: 12, horizontal: 22, reservedBottom: 88 } as const
export function sparkControlGlass() { return UIGlass.regular().interactive() }
