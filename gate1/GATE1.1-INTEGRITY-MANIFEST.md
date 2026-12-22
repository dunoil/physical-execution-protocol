# Gate 1.1 Integrity Manifest (22 Dec 2026)

Honest baseline note: the original Gate 1 run recorded SHA-256 values before
modification and verified them after, but did not preserve the values in
GATE1-REPORT.md. The baseline below is reconstructed from git history, which
is verifiable: all 14 protected files are tracked at HEAD commit bbb4984
("Proven USDC channel spike on Stellar testnet"), predating Gate 1. Baseline
= `git show HEAD:<file> | sha256sum`. Post-Gate-1 = working tree hash measured
at the start of Gate 1.1, before any Gate 1.1 modification. After Gate 1.1 =
working tree hash at end of Gate 1.1. No before value is fabricated.

| File | Baseline (git HEAD bbb4984) | Post-Gate-1 (pre-1.1) | After Gate 1.1 | Result |
|---|---|---|---|---|
| BUKTI.md | 417a6a8a7fe5d6426e0af87fa5b169d69fe2c9f7737f2ed928858a86f09ee4cf | same | same | unchanged |
| README.md | f9cdf39bde5ac42ed180fb5ad2125807eba53623a35b149933244be00e382083 | same | same | unchanged |
| demo-addresses.json | dfab0ff2156a124ff09f06dbdc871bbe292e3c7298d09c10b7da142d17933f34 | same | same | unchanged |
| package.json | 36971bd871090bc986273b34117ad8429d918698bd10599173c09777ea440607 | same | same | unchanged |
| lib/proxy.mjs | 19524ad35e41dfcdab7d71fb1309e1b88c52fac238ec561a3b1fda10c470e512 | same | same | unchanged |
| spike/channel-spike.mjs | 32d70891d57f677262e56a071f2873c15c349f1aaf4863f5dbff8c080cf019dd | same | same | unchanged |
| spike/channel-spike-usdc.mjs | a4d023813cb85c4056d8e6d43b1822b0d93bcaf349348aa85b3a916a97997401 | same | same | unchanged |
| spike/charge-spike.mjs | 641f65a7e375e8590b3f61c5279353eb51df974d0645bdf6fc85b36ebc541ef9 | same | same | unchanged |
| spike/setup-demo-accounts.mjs | ca54265e5f6279aabdd6c88e04ef794d979c3b22f0bb63d837eacacea9dff4e9 | same | same | unchanged |
| spike/proof-channel.json | 8139f6c24cc22dc412f60b45a5347a585b34bdca872d9a967ad211f3ad402209 | same | same | unchanged |
| spike/proof-channel-usdc.json | fb3c4bab0bbe2073ba82918b5d6329acb00e32a0c9023b1b904bbc83589a61d5 | same | same | unchanged |
| spike/proof-charge.json | 2851be74b04bd14fd38bbf700e769bc11997001d20d9f84fedf3bd72b88c6253 | same | same | unchanged |
| setup.sh | df072007a4295410de53f63a87b04f071eb4946d3d06a7296dd2d47e57b7833a | same | same | unchanged |
| .gitignore | c6d75f5bc4623d17e87495ae9d353367915fca539e8e5fde0eb873db1fe9cf2b | same | 77f396a65cf8bae014ec7a12a0c72ce877885daed66b923de3d239ff6619bfc6 | intentionally changed in Gate 1.1 hygiene only |

Conclusion: 13 of 14 protected files byte-identical across baseline, Gate 1,
and Gate 1.1. The only change is .gitignore in Gate 1.1, documented in
GATE1.1-REPORT.md. Original Gate 1 evidence preserved untouched:
gate1/GATE1-REPORT.md sha256 71881ca474399a6a2b81c0ae4c0303e39de16d818e8477f08ec0e9d4e6b283c8,
gate1/proof-gate1-usdc.json sha256 a212ba4451979650514a68a158739f5b79584fa8835046b9421a3f2fac7d938e.
