# Local AI hardware and model suitability report

Audit date: **1 November 2026**, approximately 14:34–14:39 GMT. Computer: **Dell XPS 15 9510**. This report concerns the computer, not the application project in this workspace.

**Verdict:** This is a capable compact-model laptop, limited principally by its **4 GiB dedicated GPU memory** and currently occupied system RAM. Use **Qwen3.5-4B Q4_K_M** as the balanced new local-model choice; **Qwen3.5-9B Q4_K_M** for better bilingual/coding quality with slower partial GPU offload. The already-installed **Qwen2.5-Coder-7B-Instruct Q4_K_M** is the immediate VS Code starting point. A **27B dense or 26–35B total-parameter MoE model** can be an occasional short-context option after freeing substantial RAM, not a comfortable background assistant in the current session.

All hardware observations below came from read-only inspection. Model characteristics and artifact sizes were checked against public publisher/runtime documentation. **Every throughput and inference-memory figure is an engineering estimate, not a benchmark or successful model-load result.** No model was loaded or prompted for this audit.

## 1. Verified hardware

| Component | Observed result | Interpretation |
|---|---|---|
| CPU | Intel Core i7-11800H, x64, 8 cores / 16 logical processors | Suitable for quantized CPU inference and partial CUDA offload |
| Clock | Windows CIM reports current/max clock of 2,304 MHz | This is nominal telemetry, not a measured sustained turbo frequency |
| CPU instructions | AVX2 and AVX-512F reported available to the current process | Optimized inference builds can use supported instructions; no instruction-throughput test performed |
| Installed RAM | 32 GiB: two 16 GiB DDR4 SO-DIMMs, configured at 3,200 MT/s | Two modules observed; active dual-channel operation was not independently measured |
| OS-usable RAM | 31.73 GiB | Small hardware-reserved difference from installed memory |
| Available RAM | 11.06 GiB initially; 10.75–10.76 GiB in later samples | Roughly 21 GiB was already in use; recommendations must account for other applications |
| Discrete GPU | NVIDIA GeForce RTX 3050 Ti Laptop GPU | Ampere, CUDA compute capability **8.6**, verified by NVIDIA tooling |
| Physical VRAM | **4,096 MiB = 4 GiB**, from `nvidia-smi` | Authoritative dedicated-capacity reading for this audit |
| NVIDIA memory snapshot | 131 MiB reserved, 0 MiB reported used, 3,965 MiB free | About **3.87 GiB** available before loading an inference runtime; usage can change |
| NVIDIA driver | **610.60**; Windows package version 32.0.16.1060 | Meets the documented Ollama NVIDIA hardware/driver requirements |
| Integrated GPU | Intel UHD Graphics; driver **32.0.101.7088** | Uses system RAM; not another large dedicated-memory accelerator |
| DXGI shared-memory allowance | **15.87 GiB per physical GPU adapter** | A Windows borrowing allowance from the same system RAM; not reserved extra memory and not additive across GPUs |
| Intel DXGI dedicated field | 128 MiB | Firmware/driver-reserved integrated graphics memory, not a separate VRAM chip pool |
| OS | Windows 11 Pro, version **26H2**, build **26300.9818**, 64-bit | Actual installed build, not an assertion about general release/support status |
| Main storage | SSSTC CA5-8D1024-Q11 NVMe SSD, 1,024.21 GB / 953.87 GiB physical | Reported Healthy; adequate capacity and appropriate storage type for local weights |
| C: volume | NTFS, 951.25 GiB total, approximately **151.95–151.96 GiB free** | Enough for several quantized candidates; disk space is not the main current constraint |
| D: volume | FAT32, 29.11 GiB, almost entirely free, through Realtek card reader | Removable/card-reader storage; FAT32's single-file limit makes it unsuitable for many model files |
| Pagefile | 34,816 MiB allocated; 1,391 MiB in use at one sample | Virtual memory is not substitute inference RAM; sustained paging would invalidate speed estimates |

Memory units: **GiB = 2^30 bytes**, **MiB = 2^20 bytes**. Publisher model-file sizes labelled GB use decimal **10^9 bytes** unless stated otherwise.

Windows WMI `AdapterRAM` reported approximately 2 GiB for Intel and just under 4 GiB for NVIDIA. Those fields were **not** used as evidence of physical VRAM. DXGI reported NVIDIA's available dedicated pool at 3,965 MiB, while NVIDIA's vendor tool confirmed 4,096 MiB physical capacity and the 131 MiB reservation. Shared GPU memory must not be added to VRAM to describe this as a 20 GB GPU. NVIDIA documents that system-memory fallback can reduce performance. [NVIDIA fallback guidance](https://nvidia.custhelp.com/app/answers/detail/a_id/5490)

Intel publishes a **2.3 GHz base / up to 4.6 GHz turbo**, configurable **35–45 W** CPU design power and **51.2 GB/s maximum memory bandwidth** for this processor. These are specifications, not measurements of sustained operation on this machine. [Intel processor specification](https://www.intel.com/content/www/us/en/products/sku/213803/intel-core-i711800h-processor-24m-cache-up-to-4-60-ghz/specifications.html)

## 2. Acceleration, power and thermal findings

**CUDA: verified at the driver/API level.** `nvidia-smi` reports CUDA driver API support **13.3**. Read-only calls to `nvcuda.dll` returned success for initialization, one CUDA device, and driver API version 13030. Compute capability 8.6 and driver 610.60 satisfy Ollama's published NVIDIA support criteria. This establishes an available CUDA device; it does not establish successful inference for every proposed model. `nvcc` was not found on PATH, so a system CUDA development toolkit was not verified. Packaged inference runtimes can supply their own CUDA runtime components. [Ollama hardware support](https://docs.ollama.com/gpu), [NVIDIA compatibility documentation](https://docs.nvidia.com/deploy/cuda-compatibility/minor-version-compatibility.html)

**Intel acceleration: plausible secondary path, untested for inference.** Installed Vulkan tooling enumerates the Intel GPU with Vulkan API 1.4.323 and NVIDIA with 1.4.341. Vulkan device enumeration is verified, but a particular model's Vulkan kernels and useful speed are not. Intel's OpenVINO requirements cover this Core generation/Intel UHD class on Windows; OpenVINO was not found in the inspected Python environment. Intel acceleration shares RAM bandwidth with the CPU and cannot pool dedicated memory with the RTX card. Prefer NVIDIA CUDA on this computer. [OpenVINO system requirements](https://docs.openvino.ai/2026/about-openvino/release-notes-openvino/system-requirements.html)

**AMD ROCm: not applicable.** No AMD GPU was enumerated. `rocminfo` and `rocm-smi` were not found on PATH. Intel SYCL inspection tools were also not found; no functioning SYCL inference installation was established.

Power and temperature observations:

- AC power connected, battery 100%, Windows energy saver off, active plan **Balanced**.
- GPU temperature **50–52°C**, instantaneous draw **12.65–13.39 W**, and 0% GPU utilization during sampled inspection. These are idle/light-load readings, not inference results.
- NVIDIA's XML telemetry exposes a **45 W current/max GPU limit** and **40 W default limit**. The simple CSV `power.limit` field returned unavailable, so the XML source is used explicitly. Dell also specifies a 45 W configuration for this model. [Dell XPS 9510 specification](https://www.dell.com/en-us/shop/dell-laptops-and-notebooks/new-xps-15-laptop/spd/xps-15-9510-laptop/ctox15w10p1c3003)
- GPU clock sample: 1,230 MHz graphics, 5,501 MHz reported memory clock. NVIDIA's telemetry reported no active thermal slowdown or power-cap clock event in that sample.
- CPU performance counter reported approximately 6% utility and a 100% performance-limit field at one instant. This does not prove absence of sustained throttling.
- ACPI CPU thermal telemetry returned **Not supported**. CPU package temperature, fan speed, actual CPU package power, battery health and sustained thermal performance could not be verified. No stress test was run.

CPU and GPU share a thin laptop's cooling and power envelope. Sustained inference may run below the short-session estimates, especially alongside development tools. Neither turbo specification nor a cool idle sample demonstrates long-run throughput.

## 3. Existing AI software and models

| Software | Verified state |
|---|---|
| Ollama | **0.40.13**, executable and installed-app record found; local `/api/version` responds |
| Ollama model state | Three stored models; `/api/ps` reports **zero currently loaded** |
| Standalone llama.cpp | `llama-cli`, `llama-server`, `llama-bench` not found on PATH; a standalone installation was not verified |
| LM Studio | Not found in inspected installed-app records, common executable locations or `lms` PATH lookup; portable/custom-location copies cannot be ruled out |
| Python | **3.11.9, 64-bit**, executed successfully; Windows Store aliases were distinguished from the real interpreter |
| PyTorch | **2.10.0+cpu**; `torch.version.cuda = null`, `torch.cuda.is_available() = false`, device count 0 |
| Other inspected Python packages | Transformers **5.1.0**, Accelerate **1.12.0** |
| Additional Python runtimes | llama-cpp-python, OpenVINO, ONNX Runtime and bitsandbytes were not found in this interpreter's package metadata; other environments were not exhaustively searched |

**The installed PyTorch is CPU-only even though the NVIDIA driver exposes a working CUDA device.** Ollama's acceleration is independent of that Python wheel. No Python package replacement or runtime update was performed.

Stored model metadata was read through Ollama's metadata endpoints, without generation or loading:

| Installed model | Parameters reported locally | Quantization | Stored package size | Context metadata / capabilities |
|---|---:|---|---:|---|
| `llama3.2:3b` | 3.213B | Q4_K_M | 2.019 GB / 1.88 GiB | 131,072; completion and tools |
| `qwen2.5-coder:7b-instruct-q4_K_M` | 7.616B | Q4_K_M | 4.683 GB / 4.36 GiB | 32,768; completion, tools and insertion |
| `deepseek-coder-v2:16b` | 15.706B | Q4_0 | 8.905 GB / 8.29 GiB | 163,840 in package metadata; completion and insertion |

The DeepSeek package maps to **DeepSeek-Coder-V2-Lite-Instruct**, described by its publisher as 16B total / 2.4B active with **128K advertised context**. The package's larger positional metadata is not a guarantee of tested usable context. Its local capability list does not advertise tools. [DeepSeek model card](https://huggingface.co/deepseek-ai/DeepSeek-Coder-V2-Lite-Instruct), [Ollama package](https://ollama.com/library/deepseek-coder-v2:16b)

## 4. How to interpret the estimates

Ranking below weights responsiveness, currently available memory, coding/bilingual usefulness and deployment maturity. It is **not a measured quality leaderboard**. Coding/reasoning descriptions are qualitative selection judgments informed by published model purpose and capability claims; no local accuracy evaluation occurred.

Estimates assume text-only inference, one concurrent sequence, roughly 4K context unless specified, a warmed optimized GGUF/CUDA backend, AC power and **no sustained paging**. They describe generated/decode tokens per second, excluding model loading, prompt ingestion, tools and network activity. Arabic tokenization can produce different words-per-second at the same tokens-per-second rate. Thinking tokens count toward generation time.

**RAM column:** approximate available system RAM needed for the **CPU-only** model working set, including weights, short cache and runtime buffers, excluding Windows and existing applications. It is a conservative baseline for planning, not a simultaneous RAM-plus-VRAM allocation. Full GPU execution still needs roughly 1–3 GiB host overhead and may retain mapped file pages; partial offload can reduce resident host weights, but staging and caching vary by backend. Leave **at least 2–3 GiB additional available RAM** beyond the planned workload. Capacity cannot be inferred from installed RAM alone.

**VRAM column:** estimated total requirement for full GPU residency at short context. If larger than available VRAM, use CPU-only execution or deliberately keep approximately **3.2–3.7 GiB** of weights/cache/buffers on GPU and leave the remainder in RAM. A model's disk file fitting in 4 GB is not sufficient by itself. All fit claims are conditional estimates pending an actual load test.

The CPU estimate uses the processor's bandwidth limit as an upper-bound sanity check, not as a benchmark: an assumed effective 25–40 GB/s divided by roughly 5 GB of dense weights gives only about 5–8 token weight passes per second, before other costs. Actual bandwidth was not measured. MoE and hybrid attention can behave differently. Expect substantial uncertainty, especially for new architectures, long prompts and partial offload.

## 5. Ranked model comparison

All memory values in this table are **estimated GiB**. `CPU / accelerated` speeds are **estimated tokens/s**, not observations. Accelerated means full GPU for small models when they fit, and partial GPU for larger models.

| Rank / Model | Parameters | Quantization | RAM, CPU budget | VRAM, full residency | Estimated Speed, CPU / accelerated | Coding | Reasoning | Compatibility on this laptop |
|---|---|---|---:|---:|---|---|---|---|
| **1. Qwen3.5-4B** | 4B class | Q4_K_M | 4–6 | 3.2–3.8 | 8–16 / **20–45** | Good compact generalist | Good compact; thinking budget matters | Best balance; text-only 4K full GPU likely, 8K conditional |
| **2. Qwen3.5-9B** | 9B class | Q4_K_M | 7–9 | 6.2–8 | 4–8 / **6–14** | Strong daily candidate | Strong daily candidate | Partial GPU; current RAM plausible with short context and careful headroom |
| **3. Ministral 3 3B Instruct 2512** | 3.4B text; separate 0.4B vision | Q5_K_M | 4–6 | 3.0–3.8 | 9–18 / **25–50** | Useful small edits/tools | Moderate | Text-only full GPU likely at 4K; Q4 offers more margin |
| **4. Qwen2.5-Coder-7B-Instruct** | 7.616B | Q4_K_M | 6–8 | 5.2–6.8 | 4–9 / **7–16** | Dedicated coder | Moderate | **Already installed**; partial GPU; immediate VS Code choice |
| **5. Qwen3.5-2B** | 2B class | Q4_K_M | 2.5–4 | 1.8–2.7 | 15–30 / **40–80** | Basic assistance | Limited on difficult work | Most headroom; full GPU likely at 4–8K |
| **6. Llama-3.2-3B-Instruct** | 3.213B | Q4_K_M | 3–5 | 2.5–3.5 | 12–25 / **30–60** | Basic | Modest | **Already installed**; likely full GPU at 4K; English-first fallback |
| **7. Phi-4-mini-instruct** | 3.8B | Q4_K_M | 4–6 | 3.0–3.9 | 8–16 / **20–45** | Useful compact | Useful compact | Full GPU conditional at 4K; larger cache quickly reduces margin |
| **8. Gemma 4 12B IT QAT** | 11.95B | Q4_0 QAT | 8–11 | 7.5–10 | 2.5–5 / **3–7** | Stronger-quality candidate | Stronger-quality candidate | Partial GPU; close applications for comfortable host headroom |
| **9. DeepSeek-R1-0528-Qwen3-8B** | 8B class | Q4_K_M | 6.5–9 | 5.8–8 | 4–8 / **6–13** | Reasoning-assisted | Reasoning specialist | Partial GPU; longer thinking increases total wait |
| **10. DeepSeek-Coder-V2-Lite-Instruct** | 15.7B stored / 2.4B active | Installed Q4_0 | 10–13 | 9.5–12 | 4–12 / **6–18** | Dedicated coder | Older, mixed | **Already installed**; partial GPU, 2–4K start; CPU-only tight now |
| **11. Gemma 4 E2B IT QAT** | 2.3B effective / 5.1B with embeddings | Q4_0 QAT | 4.5–6.5 | 3.7–4.6 | 10–22 / **12–35** | Compact alternative | Compact thinking | Full GPU uncertain even at short context; partial offload safer |
| **12. Gemma 4 26B-A4B IT QAT** | 25.2B language / 3.8B active | Q4_0 QAT | 16–21 | 15–20 | 3–8 / **3–10** | Capable candidate | Capable candidate | Free substantial RAM first; partial GPU; MoE speed very uncertain |
| **13. Qwen3-Coder-30B-A3B-Instruct** | 30.5B / 3.3B active | Q4_K_M | 20–24 | 19–23 | 3–10 / **4–12** | Coding-agent specialist | Non-thinking coding model | Free substantial RAM first; partial GPU; low concurrency |
| **14. Qwen3.8-27B** | 27B language | UD-Q4_K_M | 18–21 | 17–20 | 1–2.5 / **1.2–3** | Quality-first candidate | Quality-first candidate | Occasional slow use; substantial RAM must be freed |
| **15. Qwen3.6-35B-A3B** | 35B / 3B active | UD-Q4_K_M | 23–27 | 22–26 | 3–8 / **3–10** | Large agentic candidate | Large reasoning candidate | Tight upper envelope; most applications closed; not current-session fit |

Sources for model identities/capabilities: [Qwen3.5 4B](https://huggingface.co/Qwen/Qwen3.5-4B), [9B](https://huggingface.co/Qwen/Qwen3.5-9B), [2B](https://huggingface.co/Qwen/Qwen3.5-2B), [Qwen2.5 Coder](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct), [Qwen3 Coder](https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct), [Qwen3.8 27B](https://huggingface.co/Qwen/Qwen3.8-27B), [Qwen3.6 35B](https://huggingface.co/Qwen/Qwen3.6-35B-A3B), [Ministral 3 3B](https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512), [Llama 3.2](https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct), [Phi-4 mini](https://huggingface.co/microsoft/Phi-4-mini-instruct), [DeepSeek reasoning distill](https://huggingface.co/deepseek-ai/DeepSeek-R1-0528-Qwen3-8B), [Gemma 4 overview](https://ai.google.dev/gemma/docs/core).

Positions 12–15 rank low for daily use because of today's memory availability and latency, not because they are weaker than the compact models. The ordering among larger models is provisional; no claim is made that parameter count establishes intelligence or that this is an exhaustive worldwide model leaderboard.

## 6. Quantization and actual artifact sizes

Use Q4 for 7B-plus models here. Q5 is attractive for small models when measured headroom allows. Q6/Q8 can be useful for 2B models, but usually trade away the GPU-residency advantage at 4B and above. QAT Q4_0 is a particular quantization-aware release; it should not be treated as interchangeable in quality with every ordinary Q4_0 conversion.

These are **published text-weight file sizes**, not measured runtime allocations:

| Artifact | Q4 | Q5 | Q6 | Q8 | Consequence |
|---|---:|---:|---:|---:|---|
| Qwen3.5-2B GGUF | 1.28 GB | 1.44 GB | 1.57 GB | 2.01 GB | Q4 fastest/roomiest; Q8 text-only is still plausible on this GPU |
| Qwen3.5-4B GGUF | 2.74 GB | 3.14 GB | 3.53 GB | 4.48 GB | Q4 preferred; Q5 tighter; Q6 difficult; Q8 cannot fully fit |
| Qwen3.5-9B GGUF | 5.68 GB | 6.58 GB | 7.46 GB | 9.53 GB | Every listed quant requires CPU or partial GPU execution |
| Ministral 3 3B official GGUF | 2.15 GB | 2.47 GB | Not checked | 3.65 GB | Q4/Q5 suitable; Q8 leaves inadequate normal cache/buffer margin |
| Qwen3.8-27B GGUF | 16.5 GB | 19.8 GB | 22.0 GB | 29.0 GB | Q4 is the sensible occasional choice; Q8 is impractical with OS/runtime headroom |

The Qwen figures are from **Unsloth's published conversions**, not official Qwen quantization-quality endorsements. [2B files](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/main), [4B files](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/main), [9B files](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/tree/main), [27B files](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/tree/main), [Ministral files](https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512-GGUF/tree/main).

Google's official Gemma 4 QAT text files are **3.35 GB for E2B**, **6.98 GB for 12B**, and **14.4 GB for 26B-A4B**. E2B's name refers to effective computation, not total storage: its 3.12 GiB text file already occupies most of the available GPU pool before cache and workspaces. [E2B files](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/tree/main), [12B files](https://huggingface.co/google/gemma-4-12B-it-qat-q4_0-gguf/tree/main), [26B files](https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/tree/main).

Qwen3-Coder-30B's Q4 file is **18.6 GB / 17.32 GiB**. Qwen3.6-35B UD-Q4 is **22.1 GB / 20.58 GiB** before overhead. MoE active parameter counts do not remove the requirement to store all experts. [Coder files](https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF/tree/main), [35B files](https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/tree/main).

**Text-only assumptions matter.** Separate vision projectors add approximately 676 MB for Qwen3.5-4B, 922 MB for 9B, 842 MB for Ministral 3 3B and 987 MB for Gemma E2B, plus image processing buffers. Ordinary Ollama packages may bundle these. Its current Qwen3.5 4B CUDA/llama.cpp package is about 3.3 GB; its 2B default package uses Q8, not the Q4 option estimated above. Do not transfer the fastest Q4 text-only estimate to a differently packaged model. Explicit text-only loading depends on the runtime; this audit did not reconfigure Ollama. MLX artifacts listed alongside GGUF are not the Windows CUDA choice. [Ollama 4B package](https://ollama.com/library/qwen3.5:4b), [2B package](https://ollama.com/library/qwen3.5:2b), [llama.cpp multimodal loading](https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md)

## 7. Context windows and KV-cache limits

Context includes instructions, conversation, retrieved files, tool results, thinking and output. A 4K configuration does not permit a 4K input plus unlimited output. Reserve space for the answer. Parallel requests multiply cache/state requirements; the estimates assume one request.

| Model | Published/model context | Practical starting setting on this laptop | Higher-context caution |
|---|---|---|---|
| Qwen3.5-2B | 262K native | 4–8K | 16K text-only worth a future fit test; quality still limited by model size |
| Qwen3.5-4B | 262K native | 4K; 8K if full offload fits | 16K conditional; 32K likely requires reduced offload/host cache |
| Qwen3.5-9B | 262K native | 4–8K partial GPU | 16–32K possible after freeing RAM, but prompt latency can dominate |
| Ministral 3 3B | 256K | 4K | 8K with Q4/cache quantization and fit verification; not 256K full GPU |
| Llama 3.2 3B | 128K | 4K | 8K conditional on runtime memory; do not use the advertised maximum by default |
| Qwen2.5-Coder 7B | 32K configured; up to 131K with scaling | 4–8K | 16K after checking headroom; extended scaling is not a laptop performance promise |
| Phi-4-mini | 128K | 4K | 8K may require partial offload or Q8 cache |
| Gemma 4 E2B | 128K | 2–4K | Prefer partial GPU unless full residency is demonstrated |
| Gemma 4 12B | 256K | 4–8K | 16K conditional on free RAM and backend cache implementation |
| DeepSeek-R1-0528-Qwen3-8B | 131K configured with scaling | 4–8K | 16K increases cache and long thinking time; reduce input to preserve answer budget |
| DeepSeek-Coder-V2-Lite | 128K advertised | 2–4K | 8K only after memory check; MLA handling differs by backend |
| Gemma 4 26B-A4B | 256K | 4K after freeing RAM | 8K conditional; substantial remaining host memory needed |
| Qwen3-Coder-30B-A3B | 262K native | 4K after freeing RAM | 8K conditional; repository/tool context must be tightly managed |
| Qwen3.8-27B | 262K native | 4K after freeing RAM | 8K possible, but dense CPU execution remains very slow |
| Qwen3.6-35B-A3B | 262K native | 2–4K after freeing most RAM | Particularly little multitasking margin |

The ordinary FP16 attention-cache formula is `2 × attention layers × KV heads × head dimension × 2 bytes × tokens`. Only appropriate attention layers should be counted. Official configurations give the following **cache components**, excluding weights, recurrent state and workspaces:

| Architecture | FP16 cache bytes per token | 4K tokens | 8K tokens | 32K tokens |
|---|---:|---:|---:|---:|
| Qwen3.5 4B/9B: 8 full-attention layers × 4 KV heads × 256 | 32 KiB | 0.125 GiB | 0.25 GiB | 1.0 GiB |
| Ministral 3 3B: 26 layers × 8 × 128 | 104 KiB | 0.406 GiB | 0.813 GiB | 3.25 GiB |
| Phi-4-mini: 32 layers × 8 × 128 | 128 KiB | 0.5 GiB | 1.0 GiB | 4.0 GiB |
| DeepSeek R1 Qwen3 8B distill: 36 layers × 8 × 128 | 144 KiB | 0.563 GiB | 1.125 GiB | 4.5 GiB |

These calculations derive from the [Qwen 4B config](https://huggingface.co/Qwen/Qwen3.5-4B/raw/main/config.json), [Qwen 9B config](https://huggingface.co/Qwen/Qwen3.5-9B/raw/main/config.json), [Ministral config](https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512/blob/main/config.json), [Phi config](https://huggingface.co/microsoft/Phi-4-mini-instruct/resolve/main/config.json), and [DeepSeek distill config](https://huggingface.co/deepseek-ai/DeepSeek-R1-0528-Qwen3-8B/raw/main/config.json).

Qwen3.5 also has 24 linear-attention layers with recurrent state. Gemma 4 uses sliding attention/KV sharing, and DeepSeek-Coder-V2 uses MLA; applying an ordinary all-layer GQA formula to them would misstate memory. Q8 KV cache can approximately halve the FP16 cache component, plus metadata, where the backend supports it. Cache quantization is separate from weight quantization and was not enabled here.

Qwen recommends at least **128K context to retain its full extended-thinking capability**. This laptop recommendation deliberately uses much shorter contexts: useful compact responses are possible, but published long-reasoning benchmark behavior must not be assumed. At 128K, even Qwen3.5 4B's full-attention cache component alone is 4 GiB before model weights. [Qwen deployment guidance](https://huggingface.co/Qwen/Qwen3.5-4B)

For long-document work, **Qwen3.5-9B at 16K**, after freeing RAM and validating fit, is the first local candidate; **4B at 8K** favors responsiveness. Retrieval, chunking and summaries are preferable to feeding an entire large repository/document at once. Use cloud inference when the task actually needs 64K–256K active context with reasonable latency.

## 8. Family coverage and excluded alternatives

- **Qwen:** current compact Qwen3.5, newer Qwen3.8 27B, Qwen3.6 35B MoE and established coding variants were checked. Qwen3.5 explicitly includes English, Standard Arabic and numerous Arabic dialects in its language coverage. Coverage is not a measured Arabic-quality score at Q4. [Qwen language release](https://qwen.ai/blog?id=qwen3.5)
- **DeepSeek:** the installed Coder-V2 Lite and R1 8B distill remain useful local choices. Current full-scale models are a different class: DeepSeek-V4.1-Flash's publisher reports 552B backbone parameters plus large additional conditional memory. Its small active count does not make its stored weights laptop-sized. [Current DeepSeek card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash)
- **Llama:** 3.2 3B is an available compact fallback. Its eight officially supported languages do not include Arabic. Llama 4 Scout is 109B total / 17B active: ideal 4-bit weights alone exceed 50 GiB, excluding overhead. [Llama 3.2 card](https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct), [Llama 4 Scout card](https://huggingface.co/meta-llama/Llama-4-Scout-17B-16E-Instruct)
- **Gemma:** Gemma 4 E2B/12B/26B-A4B are included. E4B contains about 8B parameters including embeddings despite its effective-size name and is not a normal 4 GB full-GPU fit. The 31B dense option is a possible slow RAM-heavy alternative, not a daily advantage over the selected shortlist. [Gemma technical overview](https://ai.google.dev/gemma/docs/core)
- **Mistral:** Ministral 3 3B offers a good compact multilingual/tool alternative; its 8B and 14B variants need CPU/offload. Devstral Small 2 24B targets coding agents but would be CPU-heavy here; Mistral's own offline guide recommends a 24 GB GPU for 4-bit/32K deployment. Mistral Small 4's 119B total parameters exceed this laptop's practical capacity. [Mistral offline model guide](https://docs.mistral.ai/vibe/code/cli/offline-models)
- **Phi:** Phi-4-mini supports Arabic/English and tools. Phi-4-mini-flash-reasoning has specialized hybrid-runtime requirements; its advertised accelerator speedup was not applied to this machine. Phi-4-reasoning-vision-15B is a larger English-focused alternative whose quantized Windows execution was not validated. [Phi mini card](https://huggingface.co/microsoft/Phi-4-mini-instruct), [flash reasoning card](https://huggingface.co/microsoft/Phi-4-mini-flash-reasoning), [15B vision card](https://huggingface.co/microsoft/Phi-4-reasoning-vision-15B)

70B dense Q4 models generally need around 40 GiB or more just for quantized weights and metadata. CPU swapping or SSD expert streaming may make some oversized models technically start, but that is outside this report's definition of realistic interactive execution. Full DeepSeek, large Llama 4, Qwen Coder Next 80B and other large MoE variants are not suitable targets here merely because their active-parameter counts are small.

## 9. Final selections and operating approach

| Requested selection | Recommendation | Rationale and conditions |
|---|---|---|
| **1. Best overall local model** | **Qwen3.5-4B Q4_K_M**, text-only, 4K initial context | Best balance of current capabilities and likely full CUDA residency; estimated 20–45 tokens/s when fully offloaded |
| **2. Most powerful realistic occasional model** | **Qwen3.8-27B UD-Q4_K_M** | Selected quality-first upper-end candidate; free approximately 18–21 GiB working budget plus headroom, start 4K; estimated 1.2–3 tokens/s with partial GPU. This is not a proven universal quality winner or an absolute 27B size ceiling |
| **3. Best coding model for VS Code** | **Qwen2.5-Coder-7B-Instruct Q4_K_M immediately**; Qwen3.5-9B is the newer chat/edit candidate | Existing 7B package requires no download and advertises insertion/tools; newer 9B merits a future coding comparison, with higher memory/latency than compact models |
| **4. Fastest useful model** | **Qwen3.5-2B Q4_K_M**; **Llama 3.2 3B** among installed models | Estimated 40–80 tokens/s for text-only Qwen Q4; Llama approximately 30–60 if fully offloaded. Simple tasks, not difficult autonomous work |
| **5. Best Arabic and English choice** | **Qwen3.5-9B Q4_K_M** | Explicit broad Arabic/dialect coverage and greater capacity than 4B; estimated 6–14 tokens/s partial CUDA. Use 4B when responsiveness matters more |
| **6. Best autonomous coding-agent candidate** | **Qwen3-Coder-30B-A3B-Instruct Q4_K_M**, conditional large local option | Designed for agentic coding/tool use, but needs about 20–24 GiB CPU working budget before offload and freed RAM. Use Qwen3.5-9B for more practical short local tool loops; use cloud/hybrid for sustained complex autonomy |

For **advanced reasoning**, try Qwen3.5-9B for routine local work, the DeepSeek R1 8B distill as an alternative, and Qwen3.8-27B only when waiting is acceptable. For **general conversation**, choose Qwen3.5-4B; Ministral 3 3B Q5 is another responsive multilingual choice. These are recommendations for a future task-based comparison, not verified quality scores on this machine.

The hardware envelope extends beyond the selected dense 27B model: Gemma 4 26B-A4B and Qwen3-Coder 30B MoE can offer more favorable sparse computation, while Qwen3.6-35B Q4 is a tightly constrained possibility with most applications closed. **None of those fits comfortably in the currently available 10.75 GiB host RAM.** Qwen3.6 Q5 is particularly unattractive because its roughly 24.68 GiB text weights consume nearly the entire useful host budget before cache/OS.

VS Code can use the existing Ollama server through a compatible extension such as Continue. Model choice for autocomplete is distinct from chat/edit quality; short insertions should use a compact or insertion-capable model and small context. Continue's documentation warns its context defaults can cause memory errors even when a model works in Ollama directly. No extension or configuration was installed or changed. [Continue's Ollama integration](https://docs.continue.dev/customize/model-providers/top-level/ollama)

**A hybrid approach is preferable overall.** Local models suit private drafting, short code explanation, small edits, translation and offline work. Cloud inference is preferable for large repository understanding, demanding reasoning, long contexts and sustained multi-step agents. A practical division is a local 4B assistant or the existing 7B coder for routine work, with a stronger cloud model for difficult planning and review when sending the relevant data is acceptable. Fully offline operation is viable, but expect shorter contexts and lower reliability on complex tasks.

Agent workflows are limited by more than decode speed: repeated tool output, prompt reprocessing, development-server/build RAM, and error recovery can dominate. For scale, **1,000 generated tokens at 2 tokens/s take about 8.3 minutes** before prompt ingestion or tools; a long thinking trace can cost far more than a short final answer suggests. The audit did not measure end-to-end tool accuracy, task completion, prompt-processing speed or sustained thermal degradation.

## 10. Audit boundaries and verification status

Read-only evidence sources used: selected CIM hardware/OS/memory/storage properties; installed-app metadata and executable discovery; `nvidia-smi` CSV and selected XML fields; in-memory DXGI, Windows power-status and CUDA driver API queries; Vulkan summary; Python version/package metadata and PyTorch CUDA availability; Ollama version, model inventory, loaded-state and show-metadata endpoints; public model cards/configuration and quantized-file listings.

No software was installed, no model weights downloaded, no existing model loaded, no benchmark/stress test executed, no power/driver/system configuration changed, no process terminated, and no project source edited. **The only intended persistent output of the task is this requested Markdown report.** Serial numbers, hardware UUIDs, MAC addresses, device-instance identifiers, credentials and private process command lines are excluded.

Unverified items are explicit: sustained CPU/GPU performance, CPU thermals and package power, actual memory bandwidth/channel mode, current model/backend load compatibility, exact allocation at a chosen context, prompt ingestion rate, Arabic/coding accuracy at each quantization, portable runtimes outside inspected locations, and other Python environments. Availability/compatibility from documentation and memory estimates must not be mistaken for a completed local inference test.
