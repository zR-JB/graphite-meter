fn main() {
    if let Err(error) = graphite_meter_legal::embed(false) {
        panic!("client build inputs: {error}");
    }
    if std::env::var_os("DEP_GRAPHITE_MEMMOVE_WRAP").is_some() {
        println!("cargo:rustc-link-arg-bins=-Wl,--wrap=memmove");
    }
}
