# Terminal summary retry on OpenCode 2.5.1

Linux, Bun 1.4.4, plugin source at `f0f5105`. The terminals use v1. A separate reader calls v2 catchUp from the empty draft cursor, leaves, then rejoins after a server restart. Only the room marked “listed” is included in `OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS`.

The test wraps the real plugin storage. After each write it reads the key back and applies the stored Yjs updates to recover the text. It throws once after saving A. A local proxy then closes Ada’s connections. No model provider is enabled. The recording skips the wait for the no-model notice to clear. Both terminals show the default draft locked after Send.

These RPC excerpts omit credentials, repeated snapshots and routine heartbeats. Only seats that opened the editors continued past startup. Seat IDs are abbreviated. The first two updates have the same seat, draft, base and range. The second produces no storage write.

```text
KV v2 offset=0 count=0 text=""  ok
listed v1 join a6a74d46 Ada
default v1 join 30a7d821 Bo
listed v1 join 44add9a2 Bo
default v1 join 4cce738e Bo
default v1 join 845d24a1 Ada
listed v1 join cd5ce84d Bo
KV v2 offset=1 count=0 text=""  ok
listed v1 open a6a74d46 draft=86df10f3-fc74-4e24-8c7d-cc1bc77e8472 -> text=""
listed v1 open cd5ce84d draft=86df10f3-fc74-4e24-8c7d-cc1bc77e8472 -> text=""
KV v1 count=0 text=""  ok
default v1 open 845d24a1 draft=7624ae1e-3a88-4dd1-b96d-ec819f7197b0 -> text=""
default v1 open 4cce738e draft=7624ae1e-3a88-4dd1-b96d-ec819f7197b0 -> text=""
v2 snapshot cursor={"streamID":"ec60dfcd-10aa-4389-b5e1-074e3079ace8","offset":1,"order":0,"draftID":"86df10f3-fc74-4e24-8c7d-cc1bc77e8472","version":"","count":0,"sendStatus":null}
KV v2 offset=2 count=1 text="A"  drop ack
listed v1 update a6a74d46 draft=86df10f3-fc74-4e24-8c7d-cc1bc77e8472 version="" diff={"start":0,"remove":0,"insert":"A"} -> RPC error
Close 2 connections for Ada
v1 beat a6a74d46 ok
listed v1 snapshot a6a74d46 -> text="A"
listed v2 join 933e5d3b Reader -> text="A"
before retry / v2 catchUp text="A" cursor={"streamID":"ec60dfcd-10aa-4389-b5e1-074e3079ace8","offset":2,"order":1,"draftID":"86df10f3-fc74-4e24-8c7d-cc1bc77e8472","version":"28f4a51363428faafa7537c5ceb75c921cb8253b88cde7827861ca018cad8bb3","count":1,"sendStatus":null}
  edit v1 offset=2 order=1 Ada [{"start":0,"remove":0,"insert":"A"}] previousVersion="" version=28f4a51363428faafa7537c5ceb75c921cb8253b88cde7827861ca018cad8bb3
listed v1 update a6a74d46 draft=86df10f3-fc74-4e24-8c7d-cc1bc77e8472 version="" diff={"start":0,"remove":0,"insert":"A"} -> text="A"
listed v1 snapshot a6a74d46 -> text="A"
listed v1 snapshot cd5ce84d -> text="A"
KV v2 offset=3 count=2 text="AB"  ok
listed v1 update cd5ce84d draft=86df10f3-fc74-4e24-8c7d-cc1bc77e8472 version="28f4a51363428faafa7537c5ceb75c921cb8253b88cde7827861ca018cad8bb3" diff={"start":1,"remove":0,"insert":"B"} -> text="AB"
listed v1 snapshot cd5ce84d -> text="AB"
listed v1 snapshot a6a74d46 -> text="AB"
KV v1 count=1 text="Hello"  ok
default v1 update 845d24a1 draft=7624ae1e-3a88-4dd1-b96d-ec819f7197b0 version="" diff={"start":0,"remove":0,"insert":"Hello"} -> text="Hello"
KV v1 count=1 text="Hello"  ok
default v1 send 845d24a1 -> text="Hello"
Stop and restart OpenCode with the same storage
listed v2 join 5c9f8eec Reader -> text="AB"
after restart / v2 catchUp text="AB" cursor={"streamID":"ec60dfcd-10aa-4389-b5e1-074e3079ace8","offset":3,"order":2,"draftID":"86df10f3-fc74-4e24-8c7d-cc1bc77e8472","version":"51bb80bd06ec1dc2dc3181255e0d026260cfd4e9924b34246bc32aef16dd88a9","count":2,"sendStatus":null}
  edit v1 offset=2 order=1 Ada [{"start":0,"remove":0,"insert":"A"}] previousVersion="" version=28f4a51363428faafa7537c5ceb75c921cb8253b88cde7827861ca018cad8bb3
  edit v1 offset=3 order=2 Bo [{"start":1,"remove":0,"insert":"B"}] previousVersion="28f4a51363428faafa7537c5ceb75c921cb8253b88cde7827861ca018cad8bb3" version=51bb80bd06ec1dc2dc3181255e0d026260cfd4e9924b34246bc32aef16dd88a9
```
