fn main() {
    if let Err(error) = graphite_meter_legal::embed(false) {
        panic!("client build inputs: {error}");
    }
    if let Ok(argument) = std::env::var("DEP_GRAPHITE_MEMMOVE_LINK_ARG") {
        println!("cargo:rustc-link-arg-bins={argument}");
    }
}
