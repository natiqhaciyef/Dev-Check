// Renders public/icon.svg into PNGs + AppIcon.icns (run: swift render-icon.swift)
import AppKit
let root = URL(fileURLWithPath: CommandLine.arguments[1])
guard let svg = NSImage(contentsOf: root.appendingPathComponent("public/icon.svg")) else { fatalError("cannot load svg") }
func png(_ size: Int) -> Data {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSGraphicsContext.current?.imageInterpolation = .high
  svg.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}
let iconset = root.appendingPathComponent("desktop/macos/build/AppIcon.iconset")
try? FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
for s in [16, 32, 128, 256, 512] {
  try! png(s).write(to: iconset.appendingPathComponent("icon_\(s)x\(s).png"))
  try! png(s * 2).write(to: iconset.appendingPathComponent("icon_\(s)x\(s)@2x.png"))
}
try! png(512).write(to: root.appendingPathComponent("public/icon-512.png"))
try! png(192).write(to: root.appendingPathComponent("public/icon-192.png"))
try! png(180).write(to: root.appendingPathComponent("public/apple-touch-icon.png"))
print("ok")
