fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "show_main_window",
                "show_pip_window",
                "hide_pip_window",
                "toggle_pip_window",
                "open_drag_guide",
                "hide_drag_guide",
                "start_app_drag",
                "move_to_applications",
                "allow_desktop_foreground",
                "get_platform_chrome",
                "set_window_mode",
                "set_window_theme",
                "window_minimize",
                "window_toggle_maximize",
                "window_close",
                "set_notch_tray_height",
                "is_pip_open",
                "set_stt_shortcut",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
