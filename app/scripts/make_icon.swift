#!/usr/bin/env swift
// Generate OpenSky's placeholder AppIcon.icns: a soft blue-to-cyan rounded square with a white upward glide.
// Usage: swift app/scripts/make_icon.swift [output.icns]
import AppKit

let outPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "app/Resources/AppIcon.icns"

func render(_ px: Int) -> Data {
    let s = CGFloat(px)
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: s, height: s)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let box = NSRect(x: s * 0.098, y: s * 0.098, width: s * 0.804, height: s * 0.804)
    let sq = NSBezierPath(roundedRect: box, xRadius: box.width * 0.225, yRadius: box.width * 0.225)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor(srgbRed: 0.04, green: 0.12, blue: 0.3, alpha: 0.30)
    shadow.shadowBlurRadius = s * 0.035
    shadow.shadowOffset = NSSize(width: 0, height: -s * 0.018)
    shadow.set()
    NSColor(srgbRed: 0.23, green: 0.61, blue: 1, alpha: 1).setFill()
    sq.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGraphicsContext.saveGraphicsState()
    sq.addClip()
    // Soft cyan (top) to sky blue to deep sky (bottom).
    NSGradient(colors: [NSColor(srgbRed: 0.486, green: 0.827, blue: 1, alpha: 1), NSColor(srgbRed: 0.231, green: 0.612, blue: 1, alpha: 1),
                        NSColor(srgbRed: 0.118, green: 0.435, blue: 0.878, alpha: 1)],
               atLocations: [0, 0.55, 1], colorSpace: .sRGB)!.draw(in: box, angle: -75)
    // A pale glow in the upper left, like light through cloud.
    NSGradient(colors: [NSColor.white.withAlphaComponent(0.32), NSColor.white.withAlphaComponent(0)])!
        .draw(fromCenter: NSPoint(x: s * 0.36, y: s * 0.78), radius: 0, toCenter: NSPoint(x: s * 0.36, y: s * 0.78), radius: s * 0.5, options: [])
    NSGraphicsContext.restoreGraphicsState()
    // The glide: a bold upward chevron with a softer one trailing below it.
    func chevron(_ pts: [(CGFloat, CGFloat)], width: CGFloat, alpha: CGFloat) {
        let c = NSBezierPath()
        c.lineWidth = s * width
        c.lineCapStyle = .round
        c.lineJoinStyle = .round
        c.move(to: NSPoint(x: s * pts[0].0, y: s * pts[0].1))
        for p in pts.dropFirst() { c.line(to: NSPoint(x: s * p.0, y: s * p.1)) }
        NSColor.white.withAlphaComponent(alpha).setStroke()
        c.stroke()
    }
    chevron([(0.30, 0.46), (0.5, 0.67), (0.70, 0.46)], width: 0.085, alpha: 1)
    chevron([(0.37, 0.30), (0.5, 0.43), (0.63, 0.30)], width: 0.06, alpha: 0.6)
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

let set = FileManager.default.temporaryDirectory.appendingPathComponent("opensky-\(getpid()).iconset")
try? FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
for (name, px) in [("16x16", 16), ("16x16@2x", 32), ("32x32", 32), ("32x32@2x", 64), ("128x128", 128), ("128x128@2x", 256),
                   ("256x256", 256), ("256x256@2x", 512), ("512x512", 512), ("512x512@2x", 1024)] {
    try render(px).write(to: set.appendingPathComponent("icon_\(name).png"))
}
let p = Process()
p.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
p.arguments = ["-c", "icns", set.path, "-o", outPath]
try p.run(); p.waitUntilExit()
try? FileManager.default.removeItem(at: set)
print("wrote \(outPath)")
