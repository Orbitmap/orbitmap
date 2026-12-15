<p align="center">
  <a href="https://orbitmap.ai"><img src="https://orbitmap.ai/images/og-cover-v3.jpg" alt="OrbitMap: Outcome-Driven Development" width="100%"></a>
</p>

# <img src="https://orbitmap.ai/apple-touch-icon.png" alt="" width="32" height="32" align="top"> OrbitMap: what is this?

**Outcome-driven development framework.** Delegate more to agents. Lower your cognitive load. Keep track of what matters.<br>
**Three parts.** A process + a human–agent protocol + context at work-item level.<br>
**Free and open source.** A CLI and agent skills. No account. Your data in plain files or your own Postgres.

## Core beliefs embedded in the framework

1. **Humans own intent, agents deliver.** You decide what should be true. The agent makes it true.
2. **RIP code review.** You review outcomes and the product. That is where decisions get made now.
3. **Specs are a result, not a step.** Long PRDs and specifications give a false feeling of control. They should come out of the work.
4. **One protocol for humans and agents.** Same language, same phases, one alignment layer: outcomes.
5. **Your context window is smaller than the agent's.** Your brain needs summaries, questions in context, less noise. Otherwise it burns out.
6. **Agent as a mate in the same room.** You should not explain the obvious. It was there yesterday.
7. **Every session enriches team context.** Decisions get archived. That is what makes long builds smooth.
8. **More determinism.** Gates are checked twice: by the agent and by the system. A wrong move is refused, and the refusal tells the agent what to do next.
9. **No thought lost.** Hundreds of stray thoughts a day. Just say it. The system stores it in the right place.

<details>
<summary><b>Protocol</b></summary>

**Outcomes are the contract.** Agreed first, checked last. Every phase leaves something written.

<p align="center">
  <img src="docs/images/process.png" alt="The five phases as a sequence diagram between you, the agent and OrbitMap, with what each phase leaves on the intent" width="100%">
</p>

| Phase | What happens | What it leaves |
| --- | --- | --- |
| **Brainstorm** | Agent asks, one question at a time. You agree what "done" means. | Outcomes, in plain language |
| **Design** | Agent proposes an approach. You approve or change it. | Design + the decisions behind it |
| **Plan** | Design becomes tasks, in build order. | Tasks that cover every outcome |
| **Execute** | Agents build: one task at a time, or a whole intent with parallel workers. | Code changes + work logs |
| **Review** | Each outcome is checked against the result. | Outcomes delivered or dropped, release notes, updated docs |

### Gates

**Checked twice.** The skill tells the agent the rule. The system enforces it, and answers a wrong move with instructions.

- **No design before the outcome is agreed.** Nothing is built from a vague request.
- **No tasks before the design is approved.** You approve; then the plan is cut.
- **Plan must cover every outcome.** A task list with a gap does not pass.
- **Every status change carries a log entry.** Without one it is refused.
- **Agent stops at review.** It never marks its own work done.
- **A person closes each outcome.** Delivered or dropped.

</details>

<details>
<summary><b>Work items</b></summary>

- **Mission (`MS-`).** Where the team is heading for a limited time.
- **Intent (`IN-`).** One outcome you stand behind. Holds outcome, design, plan and record.
- **Task (`TS-`).** A bounded piece of an intent an agent can build and check.
- **Issue (`IS-`).** A problem or bug.
- **Idea (`ID-`).** A future possibility. Parked, not lost.
- **Vibe (`VB-`).** Work done outside any task: a discovery, a side fix.
- **Document.** What is true about the product: decisions, guides, specs.

</details>

<details>
<summary><b>Team context</b></summary>

- **Hierarchy.** Workspace → mission → intent → task. Documents sit at workspace or repo level.
- **Lazy loading.** Agent gets names and one-line summaries first. It pulls a body only when the work needs it: intent, then tasks, then one section of one document.
- **Right document, right moment.** Each document carries a "read when…" hint. Agent loads it when the work matches.
- **Agents know what other agents did.** Decisions and logs sit on the task and the intent.
- **Shared by everyone.** You, a teammate, the overnight agent: one record.

</details>

<a id="quickstart"></a>

# ⚡️ Quickstart

```bash
npm install -g orbitmap
orbitmap init --local
```

**No account.** Everything lands in `.orbitmap/` in your repo, as Markdown files you can commit. Needs Node.js 20+.<br>
**Skills included.** `init` installs them for Claude Code and Codex, and for Cursor when it is on your machine.<br>
**Then just talk.** Open your agent in the same folder and ask: "what should we build first?"

<details>
<summary><b>No agent at hand? First intent by hand</b></summary>

<!-- quickstart:start -->
```bash
orbitmap init --local --no-skills
orbitmap intent create "Ship my first feature" --outcome "Users can sign in with a magic link."
orbitmap intent list
```
<!-- quickstart:end -->

CI runs these three lines against every change, so they cannot rot.

</details>

## Choose where the data lives

**Same commands, same skills, three homes.** A bare `orbitmap init` asks; each folder keeps its own choice.

|                 | Local files             | Your own Postgres          | OrbitMap cloud                |
| --------------- | ----------------------- | -------------------------- | ----------------------------- |
| **For**         | one developer           | a team                     | a team that wants the web app |
| **Licence**     | open source             | open source                | hosted service                |
| **Account**     | none                    | none                       | required                      |
| **Set up with** | `orbitmap init --local` | `orbitmap init --postgres` | `orbitmap init --cloud`       |

Setting up Postgres for a team: see [Postgres mode](docs/user-guide.md#postgres-mode-team) in the user guide.

# 🎯 When to use OrbitMap

- **Too much chaos.** You need some structure to lower cognitive load and focus on results.
- **Markdown out of hand.** Your `.md` files are no longer manageable. You need granular context, lazy loaded.
- **You want to delegate more.** Focus on outcomes. Leave agents working overnight to deliver on the promise.
- **Review the product, not the code.** You want to move faster: build it all, then judge what you see.
- **Done with spec-driven, still want control.** No more forty-page specs. Still your call at every gate.
- **Ideas arrive mid-thread.** You don't want to lose the one that came while you worked on something else.
- **You want your own review process.** You never had the data to build one. Now every outcome, decision and log is recorded.
- **It has to scale.** You want an approach that still works when more people join.
- **Many projects, many customers.** You switch all day. Context has to travel with you.
- **Back after a week.** You can't tell what is done and what is half-done.
- **"What did we ship?"** A co-founder or customer asks. You want an answer in plain language, not a commit list.
- **Two sessions, one repo.** Today's agent contradicts yesterday's decision.

*When not to use it.* One small repo, one head, a one-week project: stay on a single Markdown file.

# 🎁 What OrbitMap gives

| Capability | What you get |
| --- | --- |
| **Outcomes as contract** | "Done" is agreed in plain language before any code. |
| **Decision record** | Every option weighed and rejected is written on the intent. Not lost in a chat. |
| **Live context** | Agent starts with the intent, its decisions and the docs that matter. Nothing explained twice. |
| **Capture** | Idea, bug, side fix: say it once, it lands in the right place. |
| **Overnight execution** | Agents build in parallel, log every change, stop at review. |
| **Outcome review** | Each outcome delivered or dropped. Release notes come from those lines, not from the diff. |
| **Living docs** | Agents update documents as part of the work, before anything closes. |
| **Shared sessions** | Picked up from any machine, by any teammate. |

<details>
<summary><b>vs <code>CLAUDE.md</code> and Markdown files</b></summary>

| | `CLAUDE.md` + `.md` files | OrbitMap |
| --- | --- | --- |
| **Size** | Grows until the agent loads all of it or none | Granular, lazy loaded |
| **Freshness** | Agent stops updating by day three | Every change goes through a command and a log |
| **State** | No status. Is it done? Nobody knows | Every item has a status. Work ends in review |
| **Team** | One file per head | One shared record |

</details>

<details>
<summary><b>vs spec-driven development</b></summary>

| | Spec-driven | OrbitMap |
| --- | --- | --- |
| **First thing written** | A long spec | A short list of outcomes |
| **Who reads it** | Nobody | You. It is a few lines |
| **The spec** | Mandatory step up front | Result of the work, updated as the agent builds |
| **Control** | A feeling of it | Four decisions that are yours: outcome, design, plan, review |

</details>

# 📖 Little stories

**"Btw, that popup."** You are deep in the payment flow. You say: "btw, make yesterday's popup taller." The agent knows the open intents, so the note lands on the right one. No questions asked. You stay in your thread.<br>
**One question at a time.** The agent needs a decision. It asks one thing, in the context of the outcome you picked. You answer in ten seconds. No wall of text, no brain damage.<br>
**Half an idea.** You have a sentence, not a spec. The agent asks, you answer, and you end with four outcomes in plain English. That list is the contract. Nothing gets built before it.<br>
**The spec changed, and you know why.** Mid-build, the agent finds the design won't hold and changes it. You get told: what changed, and the reason. You don't find out from a failing test.<br>
**A week later.** You don't remember what you built. You open the intents: every outcome delivered or dropped, release notes already written.<br>
**Night shift.** 6 pm: outcomes agreed, you say "execute". Agents work in parallel, run the tests, stop at review. Morning: outcomes to check, not diffs to read.<br>
**"Add it to the waitlist."** New session, no briefing. The agent knows which intent you mean and where it lives in the code.

# 📚 Resources

|                    |                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------- |
| **Docs**           | https://orbitmap.ai/docs                                                               |
| **Commands**       | [User guide](docs/user-guide.md): every command, configuration and each mode in depth |
| **Issues**         | https://github.com/Orbitmap/orbitmap/issues |
| **Discord**        | _coming later_ |
| **For your agent** | https://orbitmap.ai/llms.txt                        |
| **Contributing**   | [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [TRADEMARKS.md](TRADEMARKS.md) |

# ⭐ Stay up to date

**Star to bookmark.** Come back when you have time to invest in your workflow.<br>
**Watch to get notified.** A star does not send release news. Click **Watch → Custom → Releases** for that.

<p align="center">
  <a href="https://github.com/Orbitmap/orbitmap"><img src="docs/images/star.svg" alt="A cursor clicks Star on the orbitmap repository on GitHub: the button turns to Starred and small stars fly out" width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/Orbitmap/orbitmap"><b>⭐ Add your star now ↑</b></a>
</p>

# License

Apache-2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [TRADEMARKS.md](TRADEMARKS.md).
