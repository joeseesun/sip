# Force portable ARMv8-A baseline for whisper.cpp / ggml builds (no -march=native,
# no host-only ARMv8.2+/v9 extensions like SVE/I8MM/DotProd that SIGILL on Phytium D2000).
if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(aarch64|arm64|ARM64)$")
  set(GGML_NATIVE OFF CACHE BOOL "Disable host-specific instructions for portable ARM64 binaries" FORCE)
  set(GGML_CPU_ARM_ARCH "armv8-a" CACHE STRING "Baseline ARMv8-A architecture" FORCE)
endif()
