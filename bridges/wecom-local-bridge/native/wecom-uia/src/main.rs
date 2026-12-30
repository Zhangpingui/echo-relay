mod lease;
mod safety;
mod uia;
mod win_guard;

use serde_json::{json, Value};

fn write_json_and_exit(payload: Value, exit_code: i32) -> ! {
    if let Ok(line) = serde_json::to_string(&payload) {
        println!("{line}");
    }
    std::process::exit(exit_code);
}

fn resolve_home() -> String {
    std::env::var("USERPROFILE")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("HOME").ok().filter(|v| !v.trim().is_empty()))
        .unwrap_or_default()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("status");
    let home = resolve_home();

    let _lease = match lease::acquire_ax_lease(&home) {
        Ok(l) => l,
        Err(code) => {
            write_json_and_exit(
                json!({
                    "ok": false,
                    "error_code": code,
                    "error_message": "本机桥正在执行其他操作或环境不受支持。",
                    "delivery_state": "not_attempted",
                }),
                1,
            );
        }
    };

    let (payload, exit_code) = uia::run_command(cmd, &args, &home);
    write_json_and_exit(payload, exit_code);
}
