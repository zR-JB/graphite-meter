# WebSocket upload experiments

Source recovery archive only. These prototypes include instrumentation, experimental frame handling and a test driver override. Keep them on isolated test networks.

From the root of this branch, restore the short-read version on a clean checkout of the exact source revision.

```sh
d=$PWD/experiments/websocket-upload
git worktree add --detach ../socket-test 120d2c406fbdd5f5fc2a7959bcf87fdd412f63b6
cd ../socket-test
git apply --index "$d/portable.patch" "$d/shortread.patch"
git write-tree
```

Each row adds one patch to its parent. The tree hashes include the original generated assets.

| Patch | Parent | Expected Git tree |
| --- | --- | --- |
| portable | v0.16.0 | 261c073e5cd19a046aa61a10e84cb78d28f228a7 |
| shortread | portable | 5199e529bdd67e22026730906219ef5d86594dec |
| nap2 | shortread | 835da142cd3030e87c6ea2d8bf24e57ea9ff8305 |
| wsblob | shortread | 7e2e164ec0c3cca2de063d84bcd60e730e7f07db |
| wsfile | wsblob | 406391d2ab9b87bc1b0ca164d21a33c0e2b00421 |

## Local measurements

All measurements are local. The KVM kernel names refer to guest images. Keep these runs separate from hosted comparisons. Compare within each test and link only. The receiver supplies the rate. CPU populations and denominators differ across files.

For a socket run, set the upload worker message's `test` field before sending it. Its dot-separated fields are socket count, max message KiB, per-socket queue target MiB, refill divisor and optional fixed message length in bytes. Where present, the sixth field is the driver's forced stream count, set separately through `transferStreams`. The unmodified base uses POST. Link labels local, lan and fibre mean unrestricted, 10 Gbit/s and 1 Gbit/s respectively.

Six-core Chrome runs used a six-second upload with loaded probes on local HTTP/1.1 over a virtual Ethernet pair. Each group ran forwards and backwards. The first group used POST, nap2 with two streams and a 3 MiB queue, then nap2 with six streams and 1 MiB. The second used POST, nap2 with six streams and 2 MiB, then shortread with the same six streams and 2 MiB. For the latter use `6.256.2.4.131000`. Two repetitions can expose tradeoffs but cannot establish a general advantage.
