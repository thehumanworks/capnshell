// -*- mode: Bluespec; -*-
/**
 * Concealing secret values in a command's output.
 *
 * `cns secret run`, `cns run --secret` and the MCP tool `run_command` give a command secrets as
 * variables. What the command prints passes through a filter on the device that runs it, which
 * replaces every secret value with `<concealed by cns>` before anyone, or any agent, sees it.
 * Output arrives in pieces of any size, so a value can be cut anywhere. The filter therefore
 * holds back the end of what it has while that end could still grow into a value, and shows the
 * rest at once.
 *
 * What is concealed: every symbol that is part of any place where any value is written. Two
 * values that overlap, or sit one inside the other, are concealed together, and a run of
 * concealed symbols shows as one mask.
 *
 * The model: the command writes symbols 0, 1 and 2, one or two at a time; 2 is in no value. The
 * four values are chosen so that every hard case exists:
 * - [0, 1] begins [0, 1, 1]: the short one is complete while the long one may still come;
 * - [0, 1, 1] ends as [1, 1, 0] begins: two values overlap, so a value can begin in text that
 *   was already shown as concealed;
 * - [0, 1] sits inside the beginning of [1, 0, 1, 1]: text held back as "maybe the long one"
 *   contains a whole value.
 * A mask is the number -1, which no symbol equals.
 *
 * Rules
 * - noLeak: what has been shown never contains a value, however the output was cut.
 * - shownIsExact: what has been shown is exactly what the command wrote up to the held-back
 *   part, with every symbol that belongs to a value replaced, one mask for each run. So nothing
 *   else is changed, lost or reordered, and nothing shown ever has to be taken back.
 * - cutAnywhere: what is held back depends only on what was written so far, never on how it was
 *   cut into pieces. With shownIsExact, the same holds for what is shown.
 * - heldIsShort: what is held back is shorter than the longest value, and begins like one.
 * - completeAtEnd: once the command ends, nothing is held back and what was shown is the whole
 *   output with every value concealed.
 * - oneMaskPerRun: two masks never stand side by side, so what is shown does not tell how many
 *   values met or how they overlapped.
 *
 * Left out, and limits
 * - A value's other spellings (URL-encoded, base64) are further values to the filter: the
 *   model's four stand for any list of them.
 * - Nothing is shown early after a pause. Text that could be the start of a value waits for the
 *   next output or the command's end, so a value written slowly is concealed too; the cost is
 *   that a prompt ending in the first characters of a value shows without them until then.
 * - It stops accidents. A command that reverses a value, or encodes it in a way cns does not
 *   list, shows it; the model does not claim otherwise.
 * - A live terminal (`cns shell`) is not filtered: control codes cut values in ways the filter
 *   cannot follow.
 *
 * Checked by removing each guard once (the checker then finds the breach):
 * - forget how far an already shown value reaches into the held-back text (owed) -> shownIsExact,
 *   completeAtEnd (the end of a value shows; noLeak holds, because its start is still concealed)
 * - at the end, show the held-back text as it is -> noLeak, shownIsExact, completeAtEnd
 * - hold nothing back -> noLeak, shownIsExact, cutAnywhere, completeAtEnd
 * - write a second mask beside the first -> oneMaskPerRun
 */
module conceal {
  pure val SECRETS: List[List[int]] = [[0, 1], [0, 1, 1], [1, 1, 0], [1, 0, 1, 1]]
  pure val LONGEST = 4
  pure val MASK = -1
  /// How much the command writes before the model stops it: long enough for every overlap above.
  pure val MAXINPUT = 7

  /// Everything the command wrote.
  var input: List[int]
  /// Written, not yet shown.
  var held: List[int]
  /// How many symbols at the start of `held` belong to a value that began in text already shown.
  var owed: int
  /// Shown. -1 is a mask.
  var shown: List[int]
  var ended: bool

  pure def larger(a: int, b: int): int = if (a > b) a else b

  /// Whether value `s` is written in `t` at place `i`.
  pure def isAt(t: List[int], i: int, s: List[int]): bool =
    i + s.length() <= t.length() and t.slice(i, i + s.length()) == s

  /// Whether `t` from place `i` to its end begins some value without being all of it: more output could finish it.
  pure def couldBecome(t: List[int], i: int): bool = {
    val rest = t.length() - i
    rest > 0 and SECRETS.indices().exists(k => rest < SECRETS[k].length() and t.slice(i, t.length()) == SECRETS[k].slice(0, rest))
  }

  /// Whether the symbol at place `p` of `t` belongs to a value written somewhere in `t`.
  pure def inValue(t: List[int], p: int): bool =
    SECRETS.indices().exists(k => t.indices().exists(i => isAt(t, i, SECRETS[k]) and i <= p and p < i + SECRETS[k].length()))

  /// Where the longest value written at place `i` ends, or 0 when none is.
  pure def valueEnd(t: List[int], i: int): int =
    SECRETS.indices().fold(0, (far, k) => if (isAt(t, i, SECRETS[k])) larger(far, i + SECRETS[k].length()) else far)

  /// `shown` with one more symbol, or a mask in its place: a mask beside a mask is the same run.
  pure def emit(out: List[int], symbol: int, conceal: bool): List[int] =
    if (not(conceal)) out.append(symbol)
    else if (out.length() > 0 and out[out.length() - 1] == MASK) out
    else out.append(MASK)

  /**
   * The rule, said without any filter: `t` up to place `upto`, each symbol that belongs to a
   * value replaced, one mask for each run.
   */
  pure def concealed(t: List[int], upto: int): List[int] =
    range(0, upto).foldl([], (out, p) => emit(out, t[p], inValue(t, p)))

  /// The first place in `t` that could still become a value, or its length.
  pure def firstOpen(t: List[int]): int =
    range(0, t.length()).foldl(t.length(), (first, i) => if (first == t.length() and couldBecome(t, i)) i else first)

  /**
   * The filter, as the code works: it sees only the held-back text, how far an earlier value
   * reaches into it, what it already showed, and the new piece. Unless the output has ended
   * (`last`), it stops at the first place that could still become a value.
   */
  pure def filtered(before: List[int], h: List[int], reach: int, piece: List[int], last: bool): { shown: List[int], held: List[int], owed: int } = {
    val t = h.concat(piece)
    val cut = if (last) t.length() else firstOpen(t)
    val far = range(0, cut).foldl(reach, (f, i) => larger(f, valueEnd(t, i)))
    {
      shown: range(0, cut).foldl(before, (out, p) => emit(out, t[p], p < reach or inValue(t, p))),
      held: t.slice(cut, t.length()),
      owed: larger(0, far - cut),
    }
  }

  action init = all { input' = [], held' = [], owed' = 0, shown' = [], ended' = false }

  /// The command writes one piece of output.
  action write(piece: List[int]): bool = {
    val after = filtered(shown, held, owed, piece, false)
    all {
      not(ended),
      input.length() + piece.length() <= MAXINPUT,
      input' = input.concat(piece),
      shown' = after.shown,
      held' = after.held,
      owed' = after.owed,
      ended' = false,
    }
  }

  /// The command ends: what is held back is looked through once more and shown.
  action end = {
    val after = filtered(shown, held, owed, [], true)
    all { not(ended), input' = input, shown' = after.shown, held' = after.held, owed' = after.owed, ended' = true }
  }

  action rest = all { ended, input' = input, held' = held, owed' = owed, shown' = shown, ended' = ended }

  action step = any {
    nondet a = Set(0, 1, 2).oneOf()
    write([a]),
    nondet a = Set(0, 1, 2).oneOf()
    nondet b = Set(0, 1, 2).oneOf()
    write([a, b]),
    end,
    rest,
  }

  val noLeak = SECRETS.indices().forall(k => shown.indices().forall(i => not(isAt(shown, i, SECRETS[k]))))

  val shownIsExact = shown == concealed(input, input.length() - held.length())

  val cutAnywhere = not(ended) implies held == input.slice(firstOpen(input), input.length())

  val heldIsShort = held.length() < LONGEST and (held.length() == 0 or couldBecome(held, 0))

  val completeAtEnd = ended implies (held == [] and shown == concealed(input, input.length()))

  val oneMaskPerRun = shown.indices().forall(i => i == 0 or shown[i] != MASK or shown[i - 1] != MASK)

  /// A value written in one piece is concealed, and the text around it is not.
  run wholeValueTest = init.then(write([2, 0])).then(write([1, 2])).then(end)
    .expect(shown == [2, MASK, 2] and held == [])

  /// A value cut across three pieces is concealed all the same.
  run cutValueTest = init.then(write([2, 1])).then(write([0, 1])).then(write([1])).then(write([2]))
    .expect(shown == [2, MASK, 2] and held == [])

  /// Two values overlap: the second begins inside the first, after the first was shown as concealed.
  run overlappingValuesTest = init.then(write([0, 1])).then(write([1]))
    .expect(shown == [MASK] and held == [1, 1] and owed == 2)
    .then(write([2]))
    .expect(shown == [MASK, 2] and held == [])

  /// Held back as the start of a long value, the text turns out to hold a short one.
  run valueInsideHeldTextTest = init.then(write([2])).then(write([1, 0])).then(write([1]))
    .expect(shown == [2] and held == [1, 0, 1])
    .then(write([2]))
    .expect(shown == [2, 1, MASK, 2])

  /// The command ends while text is held back: it is looked through, not shown as it is.
  run endWhileHoldingTest = init.then(write([2, 0])).then(write([1])).then(end)
    .expect(shown == [2, MASK] and held == [])

  /// Output with no value in it passes unchanged, at once.
  run plainTextTest = init.then(write([2, 2])).then(write([0, 0]))
    .expect(shown == [2, 2, 0] and held == [0])
    .then(write([2])).then(end)
    .expect(shown == [2, 2, 0, 0, 2])
}
