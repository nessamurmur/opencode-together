import { fakeBackend, localBackend } from "../src/vm/index.ts"
import { contract } from "./vm/contract.ts"

await contract(fakeBackend(), true)
await contract(localBackend(), process.env.REQUIRE_KVM === "1")
