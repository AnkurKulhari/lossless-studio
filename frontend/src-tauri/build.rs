fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/media.m");
        println!("cargo:rerun-if-changed=src/playback.m");
        println!("cargo:rerun-if-changed=src/output.m");
        println!("cargo:rerun-if-changed=src/output.h");
        cc::Build::new()
            .file("src/media.m")
            .file("src/playback.m")
            .file("src/output.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("studio_media");
        println!("cargo:rustc-link-lib=framework=MediaPlayer");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=CoreAudio");
        println!("cargo:rustc-link-lib=framework=AudioToolbox");
    }
    tauri_build::build()
}
