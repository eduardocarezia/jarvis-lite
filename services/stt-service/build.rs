// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

fn main() {
    #[cfg(unix)]
    {
        let vendor = std::path::Path::new("vendor/qwen-asr");
        if vendor.exists() {
            let mut build = cc::Build::new();
            build
                .include(vendor)
                .opt_level(3)
                .warnings(false)
                .flag_if_supported("-ffast-math")
                .file(vendor.join("qwen_asr.c"))
                .file(vendor.join("qwen_asr_kernels.c"))
                .file(vendor.join("qwen_asr_kernels_generic.c"))
                .file(vendor.join("qwen_asr_kernels_neon.c"))
                .file(vendor.join("qwen_asr_kernels_avx.c"))
                .file(vendor.join("qwen_asr_audio.c"))
                .file(vendor.join("qwen_asr_encoder.c"))
                .file(vendor.join("qwen_asr_decoder.c"))
                .file(vendor.join("qwen_asr_tokenizer.c"))
                .file(vendor.join("qwen_asr_safetensors.c"));

            #[cfg(target_os = "macos")]
            {
                build
                    .define("USE_BLAS", None)
                    .define("ACCELERATE_NEW_LAPACK", None);
                println!("cargo:rustc-link-lib=framework=Accelerate");
            }

            build.compile("qwen_asr");
            println!("cargo:rustc-cfg=has_qwen_asr");
            println!("cargo:rerun-if-changed=vendor/qwen-asr");
        }
    }
    println!("cargo:rustc-check-cfg=cfg(has_qwen_asr)");
}
