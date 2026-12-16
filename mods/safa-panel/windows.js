// Run by shots.sh with `osascript -l JavaScript`: every app window as
// pid, window id, on screen (1/0), area, width, height, title (tab-separated).
// macOS gives titles only with the Screen Recording permission.
ObjC.import("CoreGraphics");
function run() {
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListExcludeDesktopElements, 0)));
  return all.filter(w => w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width > 200 && w.kCGWindowBounds.Height > 150).map(w => {
    const width = Math.round(w.kCGWindowBounds.Width), height = Math.round(w.kCGWindowBounds.Height);
    return [w.kCGWindowOwnerPID, w.kCGWindowNumber, w.kCGWindowIsOnscreen ? 1 : 0, width * height, width, height, (w.kCGWindowName || "").replace(/\s+/g, " ")].join("\t");
  }).join("\n");
}
