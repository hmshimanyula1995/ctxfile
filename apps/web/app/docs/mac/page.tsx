import { Guide } from "@/components/Reading";
import { MAC_SOURCE, macRelease } from "@/lib/mac-release";
import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Mac setup and shared context",
  description:
    "Start a Mac workspace, choose your default agent, save local history and follow an MCP project thread.",
};

export default function MacGuide() {
  const release = macRelease();
  return (
    <Guide
      group="Mac preview"
      title="Set up ctxfile for Mac"
      topic="panel"
      summary={
        <>
          Keep one conversation while you change agents. The app manages the thread and starts the provider
          clients you choose.
        </>
      }
    >
      {release ? (
        <div className="callout">
          <p>
            <a href={release.url}>Download {release.tag}</a> for Apple silicon on macOS 14 or newer. Check the{" "}
            <Link href="/mac#install-mac">checksum</Link>, open the DMG and drag ctxfile into Applications.
            Developers can <a href={release.source}>build from source</a> with Xcode 26 or newer.
          </p>
        </div>
      ) : (
        <div className="callout">
          <p>
            <strong>Preview 0.3.0.</strong> <a href={MAC_SOURCE}>Build it from source</a> on an Apple silicon Mac
            with Xcode 26 or newer. The app then runs on macOS 14 or newer, but Xcode 26 itself needs a newer
            macOS. There is no signed download yet. To work across editors today, use the{" "}
            <Link href="/docs/clients#manual">published MCP server</Link>.
          </p>
        </div>
      )}
      <h2>Start with two clients</h2>
      <ol>
        <li>
          Open ctxfile from Applications. The app bundles Node and the ctxfile server.
        </li>
        <li>
          Open <strong>Connections</strong> and choose <strong>Set up</strong> next to ChatGPT or Claude. It
          installs the provider’s own client and opens the sign-in. For the others, get the client from the
          provider first. See <Link href="/docs/providers">provider sign-in</Link> for each one.
        </li>
        <li>
          Use the gear next to an agent to set a default for new threads. Leave the model ID blank for
          automatic selection. Existing threads retain their lead.
        </li>
        <li>
          Choose <strong>Direct</strong> to ask one agent, or <Link href="/docs/lead">Lead</Link> to choose
          who can collaborate. Changing the selection sends nothing.
        </li>
      </ol>
      <p>
        Use <Link href="/docs/providers#open">Open</Link> to visit a provider’s Mac app or website. Workspace
        turns may only appear in ctxfile.
      </p>
      <h2 id="access">Let agents work in your project</h2>
      <p>
        Choose a folder with <strong>Project</strong>. The menu next to it says how far agents may go there.
        Each project has its own setting, and it starts with the first one.
      </p>
      <ul>
        <li>
          <strong>Only this thread</strong>: agents see the thread and what you attach.
        </li>
        <li>
          <strong>Read files</strong>: they can also look through the project.
        </li>
        <li>
          <strong>Change files</strong>: they can also edit files in the project. They don’t get your own
          tools, and commands that Codex runs can only write in the project.
        </li>
        <li>
          <strong>Full agent</strong>: Claude Code and Codex use the skills, servers and rules you set up in
          them. What you allowed there is allowed here, and everything else is refused. Hooks, servers and
          settings that come with the project don’t run. Gemini, Grok and Muse can change files.
        </li>
      </ul>
      <p>
        Agents you ask by voice keep to the same setting. For them, Full agent counts as Change files, and
        changing files has to be turned on in the voice settings as well.
      </p>
      <p>
        In a team, only the lead can change files. Assistants can read them. Files in the project that hold
        secrets, such as <code>.env</code>, are closed to agents and the commands they run in every mode. In
        Full agent, servers you set up in Codex work outside these limits, as they do when you use Codex by
        itself. If you gave Codex stricter permissions, they stay.
      </p>
      <h3>Undo what an agent changed</h3>
      <p>
        Each answer lists the files that changed while the agent worked. <strong>Undo</strong> puts them back
        exactly as they were, and <strong>Redo</strong> brings the changes back. It also works when you stopped
        the agent, and in folders without Git. A file that was changed again since stays as it is, and ctxfile
        names it. The answer then says how many files went back, and you can still undo the rest or redo. If
        you edited a file yourself in that time, it is in the list too, so look through it first.
      </p>
      <p>
        What you asked for by voice is listed in the thread you asked in. If the voice worked in another project
        than that thread’s, the list gets a thread of its own. Only one agent changes a project at a time, so
        undoing the work of one never takes back the work of another.
      </p>
      <p>
        Undo works for a week. It covers files in the project that Git doesn’t ignore and that don’t hold
        secrets, up to 30,000 files or 500 MB. It can’t take back what a command did elsewhere.
      </p>
      <h2 id="desktop">Continue in ChatGPT or Claude on your Mac</h2>
      <ol>
        <li>
          In Workspace, start a draft or open an existing task. Choose <strong>Continue in</strong> at the top
          of the window. Select ChatGPT or Claude. Connect Codex or Claude Code first if prompted.
        </li>
        <li>
          Review the handoff and choose <strong>Send and open</strong>. This uses one subscription request and
          creates a saved local desktop chat. The opening message includes the reviewed task as a single
          handoff. Earlier chat bubbles remain in ctxfile.
        </li>
        <li>
          Continue in that exact desktop chat. Return to ctxfile to see completed questions and answers. While
          this thread is open, ctxfile checks on return and every 15 seconds. You can also choose{" "}
          <strong>Linked chats → Sync now</strong>.
        </li>
        <li>
          To stop importing, choose <strong>Stop syncing</strong>. Each app retains its own copy. If you later
          want to send a revised workspace brief to the same provider, stop syncing and start a new reviewed
          handoff.
        </li>
      </ol>
      <p>
        Only new text comes back automatically. Browser chats, unrelated sessions, attachments, reasoning,
        tool logs and file edits remain outside the link. Imported messages are redacted and included in your
        next context review. Turn on local history before quitting to keep the link.
      </p>
      <p>
        ChatGPT uses <a href="https://learn.chatgpt.com/docs/app/commands">local desktop chat links</a>.
        Claude uses <a href="https://code.claude.com/docs/en/sessions">Claude Code sessions</a> and requires
        the same local session ID. A client that forks or copies a chat can break continuity. The Claude path
        has fixture coverage and awaits a live signed-in check.
      </p>
      <h2 id="history">Keep decisions between launches</h2>
      <p>
        Threads begin in session-only mode. Click <strong>Enable local history</strong> to save encrypted
        history on this Mac. Use the pin on an important message to keep it in future requests. Older unpinned
        messages may drop out as a thread grows. Use <strong>Context</strong> to inspect the thread.
      </p>
      <h2 id="follow">Work with the same thread in another client</h2>
      <ol>
        <li>
          In <strong>Shared context</strong>, choose the same project folder your other client uses. Select{" "}
          <strong>Connect via MCP</strong> for a configuration you can merge into that client. Keep the app in
          place since the configuration references its bundle.
        </li>
        <li>
          Choose <strong>Follow</strong> next to an existing project thread. For a new one, use{" "}
          <strong>Share with agents</strong> first, review the text and give it a name. You can also follow
          project memory and open task titles.
        </li>
        <li>
          Send a new question. The app refreshes these sources before the request and shows the combined
          context for review. If a source is unavailable, check the folder and refresh the thread list.
        </li>
        <li>
          For two-way sharing, turn on <strong>Save each new question and final reply</strong>. Long messages
          use excerpts. Assistant discussions stay in the Mac thread. Changing the project or linked thread
          turns off automatic saving.
        </li>
      </ol>
      <p>
        Connected MCP clients can read the separate copy in the project database. Erasing Mac history leaves
        that copy in place. Configured <Link href="/docs/sync">Sync</Link> can carry it to other devices.{" "}
        <Link href="/docs/webchat">Web chats</Link> require their own connection.
      </p>
      <h2>Ask about changes and merges</h2>
      <p>
        Choose <strong>Project</strong> in chat and select the Git repository root. Its name stays next
        to your draft. Ask your question, then choose <strong>Review &amp; send</strong>. Check the changed
        paths, commit subjects and author names before sending. Cached remote branches can be out of date.
        Use the folder menu to add a project brief, change folders or remove the project.
      </p>
      <p>
        For a GitHub.com origin, <strong>Check GitHub</strong> uses GitHub CLI on your Mac to read recent
        merges into the default branch, including squash merges. It shows up to eight merges from the 100
        most recently updated closed pull requests. This requires a separate GitHub CLI sign-in. You can
        also send with local history alone.
      </p>
      <h2>Change project leads or continue in code</h2>
      <p>
        In <strong>Projects</strong>, select folders. <strong>Add to chat</strong> attaches project names,
        thread counts and leads. <strong>Hand off</strong> changes the assigned lead for the selected Mac
        threads after confirmation. It doesn’t upload the folders or migrate provider accounts.
      </p>
      <p>
        With a folder selected, open <strong>More</strong> and choose{" "}
        <strong>Continue in a coding client</strong>. Check the handoff, then open an interactive Codex or
        Claude Code session. That client can access the project and ask to edit it. Review changes there and
        ask it to save an update to the same thread.
      </p>
      <p>
        For a draft pull request, publish your feature branch separately first. Use{" "}
        <strong>More → Draft pull request</strong> to check the GitHub CLI account, repository, branch and
        commit. Review the title and description before confirming. The app does not push commits.
      </p>
    </Guide>
  );
}
