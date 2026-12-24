use std::env::var;

fn main() {
    println!("cargo:rerun-if-changed=src/memmove.c");
    let target = |key: &str| var(format!("CARGO_CFG_TARGET_{key}")).unwrap_or_default();
    if target("OS") != "linux" || target("ARCH") != "x86_64" {
        return;
    }
    cc::Build::new()
        .file("src/memmove.c")
        .compile("graphite-memmove");
    println!("cargo:rustc-link-arg-tests=-Wl,--wrap=memmove");
    if target("ENV") == "musl"
        && target("FEATURE")
            .split(',')
            .any(|name| name == "crt-static")
    {
        println!("cargo:link-arg=-Wl,--wrap=memmove");
    }
}
