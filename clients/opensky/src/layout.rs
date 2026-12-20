//! Where the command box may be and how tall.

/// Margin kept free of the work-area edge, in logical pixels.
pub const MARGIN: f64 = 12.0;
pub const MIN_H: f64 = 300.0;

/// The box height the page asked for, cut to the monitor's work area (the screen without the taskbar) minus
/// the margin on both sides. The page scrolls its Now and Recent areas inside the smaller box.
pub fn clamp_height(wanted: f64, work_height_logical: f64) -> f64 {
    let room = (work_height_logical - 2.0 * MARGIN).max(MIN_H);
    wanted.clamp(MIN_H.min(room), room)
}

/// A top edge that keeps `[y, y + h]` inside `[top, bottom]` (physical pixels).
pub fn keep_inside(y: f64, h: f64, top: f64, bottom: f64) -> f64 {
    y.min(bottom - h).max(top)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tall_box_is_cut_to_the_work_area() {
        // 1200 px screen, taskbar 48 px: the Now card asked for 1135 px
        assert_eq!(clamp_height(1135.0, 1152.0), 1128.0);
        assert_eq!(clamp_height(500.0, 1152.0), 500.0);
        assert_eq!(clamp_height(100.0, 1152.0), 300.0);
        assert_eq!(clamp_height(2000.0, 500.0), 476.0);
        assert_eq!(clamp_height(2000.0, 200.0), 300.0, "never below the minimum");
    }

    #[test]
    fn the_box_is_moved_up_to_stay_on_screen() {
        assert_eq!(keep_inside(900.0, 500.0, 0.0, 1152.0), 652.0);
        assert_eq!(keep_inside(100.0, 500.0, 0.0, 1152.0), 100.0);
        assert_eq!(keep_inside(-50.0, 500.0, 0.0, 1152.0), 0.0);
    }
}
