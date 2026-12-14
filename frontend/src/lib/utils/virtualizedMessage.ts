export function shouldUnmountVirtualizedMessage(
  keepMounted: boolean,
  isIntersecting: boolean,
): boolean {
  return !keepMounted && !isIntersecting;
}
