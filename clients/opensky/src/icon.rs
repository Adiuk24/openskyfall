//! The glide mark (sky-blue rounded square, white chevron) drawn in code, so no image crate or file is needed.

fn dist_seg(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let (dx, dy) = (bx - ax, by - ay);
    let t = (((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
    ((px - ax - t * dx).powi(2) + (py - ay - t * dy).powi(2)).sqrt()
}

/// RGBA pixels, `n` by `n`.
pub fn rgba(n: u32) -> Vec<u8> {
    let s = n as f32;
    let mut out = Vec::with_capacity((n * n * 4) as usize);
    for y in 0..n {
        for x in 0..n {
            let (fx, fy) = ((x as f32 + 0.5) / s, (y as f32 + 0.5) / s);
            // rounded square, radius 0.24
            let (qx, qy) = ((fx - 0.5).abs() - 0.5 + 0.24, (fy - 0.5).abs() - 0.5 + 0.24);
            let d = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt() + qx.max(qy).min(0.0) - 0.24;
            let cover = (0.5 - d * s).clamp(0.0, 1.0);
            // gradient #7CD3FF -> #3395FA -> #1E6FE0 along the diagonal
            let t = (fx + fy) / 2.0;
            let (a, b, k) = if t < 0.5 { ([0x7C, 0xD3, 0xFF], [0x33, 0x95, 0xFA], t * 2.0) } else { ([0x33, 0x95, 0xFA], [0x1E, 0x6F, 0xE0], (t - 0.5) * 2.0) };
            let mut c: [f32; 3] = std::array::from_fn(|i| a[i] as f32 + (b[i] as f32 - a[i] as f32) * k);
            // chevron ^ : (0.28,0.60) -> (0.5,0.38) -> (0.72,0.60)
            let w = dist_seg(fx, fy, 0.28, 0.60, 0.5, 0.38).min(dist_seg(fx, fy, 0.5, 0.38, 0.72, 0.60));
            let ink = (0.5 - (w - 0.055) * s).clamp(0.0, 1.0);
            for v in c.iter_mut() {
                *v += (255.0 - *v) * ink;
            }
            out.extend([c[0] as u8, c[1] as u8, c[2] as u8, (cover * 255.0) as u8]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn mark_is_transparent_in_the_corner_and_blue_in_the_middle_with_white_chevron() {
        let n = 64;
        let px = super::rgba(n);
        assert_eq!(px.len(), (n * n * 4) as usize);
        assert_eq!(px[3], 0, "corner transparent");
        let at = |x: u32, y: u32| &px[((y * n + x) * 4) as usize..][..4];
        assert_eq!(at(32, 8)[3], 255);
        assert!(at(32, 8)[2] > at(32, 8)[0], "blue");
        let c = at(32, 25); // on the chevron tip
        assert!(c[0] > 200 && c[1] > 200, "white ink {c:?}");
    }
}
