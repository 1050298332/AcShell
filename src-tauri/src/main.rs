// Windows 发布版本不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    acshell_lib::run()
}
