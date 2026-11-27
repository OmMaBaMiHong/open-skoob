fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_companion_voice();
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["companion_voice"]),
        ))
        .expect("Unable to configure desktop voice permissions");
    } else {
        tauri_build::build();
    }
}

fn build_companion_voice() {
    use std::{path::PathBuf, process::Command};

    fn xcrun(args: &[&str]) -> String {
        let result = Command::new("xcrun").args(args).output().expect("Xcode is required");
        assert!(result.status.success(), "xcrun {args:?}: {}", String::from_utf8_lossy(&result.stderr));
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    }

    let source = "native/CompanionVoice.swift";
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let architecture = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("Unsupported macOS architecture"),
    };
    let sdk = xcrun(&["--sdk", "macosx", "--show-sdk-path"]);
    let compiler = PathBuf::from(xcrun(&["--find", "swiftc"]));
    let swift_libraries = compiler.parent().unwrap().join("../lib/swift");
    let result = Command::new(&compiler)
        .args(["-parse-as-library", "-O", "-emit-library", "-static", "-module-name", "SkoobCompanionVoice"])
        .args(["-target", &format!("{architecture}-apple-macosx13.0"), "-sdk", &sdk])
        .arg(source)
        .arg("-o")
        .arg(out.join("libSkoobCompanionVoice.a"))
        .status()
        .expect("Unable to run swiftc");
    assert!(result.success(), "Building Companion Voice requires the macOS 26 SDK");
    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-search=native={}/macosx", swift_libraries.display());
    println!("cargo:rustc-link-search=native={}/macosx", swift_libraries.join("../swift_static").display());
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=SkoobCompanionVoice");
    for framework in ["AVFoundation", "Speech"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
