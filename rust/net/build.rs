use std::env::var;

fn main() {
    println!("cargo:rerun-if-changed=src/memmove.c");
    if var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("musl")
        && var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
    {
        cc::Build::new()
            .file("src/memmove.c")
            .flag("-fno-tree-loop-distribute-patterns")
            .link_lib_modifier("+whole-archive")
            .compile("graphite-memmove");
    }
}
