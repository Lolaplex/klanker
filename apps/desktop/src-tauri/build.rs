fn main() {
    tauri_build::build();
    // Expose the build OUT_DIR so the #[cfg(test)] #[link] block in lib.rs
    // can pull `resource.lib` (tauri-winres' version-info + comctl32-v6
    // manifest) into test binaries only. Search paths alone link nothing.
    #[cfg(windows)]
    println!(
        "cargo:rustc-link-search={}",
        std::env::var("OUT_DIR").expect("OUT_DIR")
    );
}
