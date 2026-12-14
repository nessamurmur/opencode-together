# Terminal summary retry on OpenCode 2.5.1

Linux, Bun 1.4.4, plugin source at `3d68c07`. The terminals use v1. A separate reader calls v2 catchUp from the empty draft cursor, leaves, then rejoins after a server restart. Only the room marked “listed” is included in `OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS`.

The test wraps the real plugin storage. After each write it reads the key back and applies the stored Yjs updates to recover the text. It throws once after saving A. A local proxy then closes Ada’s connections. No model provider is enabled. The recording skips the wait for the no-model notice to clear. Both terminals show the default draft locked after Send.

These RPC excerpts omit credentials, repeated snapshots and routine heartbeats. Ada opened the editor with seat `4764d6f4` and kept it through reconnect and retry. Seat IDs are abbreviated. The first two updates have the same seat, draft, base and range. The second produces no storage write.

```text
default v1 join 2f70e4c5 Bo
KV v2 offset=0 count=0 text=""  ok
listed v1 join 8a808a50 Bo
default v1 join d88747aa Ada
listed v1 join 11781eec Ada
listed v1 join 4764d6f4 Ada
KV v2 offset=1 count=0 text=""  ok
listed v1 open 4764d6f4 draft=2d91c03a-b0a1-45df-bcb9-3265bfd45094 -> text=""
listed v1 open 8a808a50 draft=2d91c03a-b0a1-45df-bcb9-3265bfd45094 -> text=""
KV v1 count=0 text=""  ok
default v1 open d88747aa draft=5ac939e4-b6f4-4944-885a-78590642f25b -> text=""
default v1 open 2f70e4c5 draft=5ac939e4-b6f4-4944-885a-78590642f25b -> text=""
v2 snapshot cursor={"streamID":"02ab3ad7-8a10-43ca-b457-7b6ebed4962b","offset":1,"order":0,"draftID":"2d91c03a-b0a1-45df-bcb9-3265bfd45094","version":"","count":0,"sendStatus":null}
KV v2 offset=2 count=1 text="A"  drop ack
listed v1 update 4764d6f4 draft=2d91c03a-b0a1-45df-bcb9-3265bfd45094 version="" diff={"start":0,"remove":0,"insert":"A"} -> RPC error
Close 2 connections for Ada
v1 beat 4764d6f4 ok
listed v1 snapshot 4764d6f4 -> text="A"
listed v2 join 477615da Reader -> text="A"
before retry / v2 catchUp text="A" cursor={"streamID":"02ab3ad7-8a10-43ca-b457-7b6ebed4962b","offset":2,"order":1,"draftID":"2d91c03a-b0a1-45df-bcb9-3265bfd45094","version":"6cb50e18b73777c71baa4a0611fd66e1d302b2cd7f618a2e8002b4be5bcb6685","count":1,"sendStatus":null}
  edit v1 offset=2 order=1 Ada [{"start":0,"remove":0,"insert":"A"}] previousVersion="" version=6cb50e18b73777c71baa4a0611fd66e1d302b2cd7f618a2e8002b4be5bcb6685
listed v1 update 4764d6f4 draft=2d91c03a-b0a1-45df-bcb9-3265bfd45094 version="" diff={"start":0,"remove":0,"insert":"A"} -> text="A"
listed v1 snapshot 4764d6f4 -> text="A"
listed v1 snapshot 8a808a50 -> text="A"
KV v2 offset=3 count=2 text="AB"  ok
listed v1 update 8a808a50 draft=2d91c03a-b0a1-45df-bcb9-3265bfd45094 version="6cb50e18b73777c71baa4a0611fd66e1d302b2cd7f618a2e8002b4be5bcb6685" diff={"start":1,"remove":0,"insert":"B"} -> text="AB"
listed v1 snapshot 8a808a50 -> text="AB"
listed v1 snapshot 4764d6f4 -> text="AB"
KV v1 count=1 text="Hello"  ok
default v1 update d88747aa draft=5ac939e4-b6f4-4944-885a-78590642f25b version="" diff={"start":0,"remove":0,"insert":"Hello"} -> text="Hello"
KV v1 count=1 text="Hello"  ok
default v1 send d88747aa -> text="Hello"
Stop and restart OpenCode with the same storage
listed v2 join 71288cea Reader -> text="AB"
after restart / v2 catchUp text="AB" cursor={"streamID":"02ab3ad7-8a10-43ca-b457-7b6ebed4962b","offset":3,"order":2,"draftID":"2d91c03a-b0a1-45df-bcb9-3265bfd45094","version":"ab15ee5fcf073bdfe3d2e9eaf5fad123e3734f9eee30e8b1cd3eeb461ffffaa4","count":2,"sendStatus":null}
  edit v1 offset=2 order=1 Ada [{"start":0,"remove":0,"insert":"A"}] previousVersion="" version=6cb50e18b73777c71baa4a0611fd66e1d302b2cd7f618a2e8002b4be5bcb6685
  edit v1 offset=3 order=2 Bo [{"start":1,"remove":0,"insert":"B"}] previousVersion="6cb50e18b73777c71baa4a0611fd66e1d302b2cd7f618a2e8002b4be5bcb6685" version=ab15ee5fcf073bdfe3d2e9eaf5fad123e3734f9eee30e8b1cd3eeb461ffffaa4
```
