// -*- mode: Bluespec; -*-
// Scenarios for the Jupiter model, and the cases that compare its transform with the source.

module JupiterTest {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "none").* from "./Jupiter"

  action deliverAll = Receive(1).then(Receive(1)).then(Receive(2)).then(Receive(2))

  // Concurrent insertions at the same position: the later request goes after the earlier one.
  run tieBreakTest = init.then(Type(1, 1, 0, true)).then(Type(2, 1, 0, true))
    .then(Send(1)).then(Send(2)).then(Commit(1)).then(Commit(2))
    .expect(s.tie and s.log.nth(1).ranges == [{ start: 2, remove: 0, insert: [20] }])
    .then(deliverAll)
    .expect(quiescent and Converged and serverText == [1, 10, 20, 2])

  // The v2 server refuses the stale request. The client rebases it, sends it again and reaches the same text.
  run refusedTest = init.then(Type(1, 1, 0, true)).then(Type(2, 1, 0, true))
    .then(Send(1)).then(Send(2)).then(Commit(1)).then(Refuse(2))
    .then(Receive(2)).expect(s.tie and s.clients.get(2).local.head().ranges == [{ start: 2, remove: 0, insert: [20] }])
    .then(Receive(2)).expect(not(s.clients.get(2).waiting))
    .then(Send(2)).then(Commit(2)).then(Receive(1)).then(Receive(1)).then(Receive(1)).then(Receive(2))
    .expect(quiescent and Converged and serverText == [1, 10, 20, 2])

  // A delete over a concurrent insertion keeps the inserted text and is split around it.
  run deleteAroundInsertTest = init.then(Type(1, 1, 0, true)).then(Type(2, 0, 2, false))
    .then(Send(1)).then(Send(2)).then(Commit(1)).then(Commit(2))
    .expect(s.log.nth(1).ranges == [{ start: 0, remove: 1, insert: [] }, { start: 2, remove: 1, insert: [] }])
    .then(deliverAll)
    .expect(quiescent and Converged and serverText == [10])

  // Both clients delete the same text. The second batch is emptied and absorbed, not sent.
  run absorbTest = init.then(Type(1, 0, 1, false)).then(Type(2, 0, 1, false))
    .then(Send(1)).then(Commit(1)).then(Receive(1)).then(Receive(2))
    .expect(s.clients.get(2).local.head().ranges == [])
    .then(Absorb(2))
    .expect(quiescent and Converged and serverText == [2] and absorbedEdit)
}

// check-jupiter.sh writes Cases to an ITF trace and compares every case with transformSummary.
module JupiterSource {
  import JupiterOT(TransformMutant = "none").* from "./Jupiter"

  pure val Base: Text = [1, 2, 3]
  pure def singles(insert: int): List[Batch] =
    range(0, Base.length() + 1).foldl(List(), (acc, start) =>
      range(0, Base.length() - start + 1).foldl(acc, (acc2, remove) =>
        [List(), [insert]].foldl(acc2, (acc3, ins) =>
          if (remove > 0 or ins.length() > 0) acc3.append([{ start: start, remove: remove, insert: ins }]) else acc3)))
  // Two ranges in order. Two insertions at one position would be one range.
  pure def doubles(insert: int): List[Batch] =
    singles(insert).foldl(List(), (acc, a) => singles(insert).foldl(acc, (acc2, b) => {
      val end = a.nth(0).start + a.nth(0).remove
      if (b.nth(0).start > end or (b.nth(0).start == end and (a.nth(0).remove > 0 or b.nth(0).remove > 0))) acc2.append(a.concat(b))
      else acc2
    }))
  type Case = { peer: Batch, local: List[Batch], peerOut: Batch, localOut: List[Batch] }
  pure def caseOf(peer: Batch, local: List[Batch]): Case = {
    val m = rebase(peer, local.foldl(List(), (acc, b) => acc.append({ id: acc.length(), ranges: b })))
    { peer: peer, local: local, peerOut: m.peer, localOut: m.local.foldl(List(), (acc, l) => acc.append(l.ranges)) }
  }
  pure val Peers = singles(7).concat(doubles(7))
  pure val Cases: List[Case] = List(
    Peers.foldl(List(), (acc, p) => singles(8).foldl(acc, (acc2, l) => acc2.append(caseOf(p, [l])))),
    singles(7).foldl(List(), (acc, p) => doubles(8).foldl(acc, (acc2, l) => acc2.append(caseOf(p, [l])))),
    // Two local batches: the second is typed on the text the first produced.
    singles(7).foldl(List(), (acc, p) => singles(8).foldl(acc, (acc2, l) =>
      singles(9).foldl(acc2, (acc3, m) =>
        if (validBatch(applyRanges(Base, l), m)) acc3.append(caseOf(p, [l, m])) else acc3))),
  ).foldl(List(), (acc, part) => acc.concat(part))

  var cases: List[Case]
  action init = cases' = Cases
  action step = cases' = cases
}
