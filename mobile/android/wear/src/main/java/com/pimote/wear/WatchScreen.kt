package com.pimote.wear

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.material3.*

@Composable
fun WatchScreen(watch: Watch) {
    val state by watch.state.collectAsStateWithLifecycle()
    var destination by rememberSaveable(stateSaver = DecisionSaver) { mutableStateOf(null) }
    val send: (String) -> Unit = { answer ->
        val key = destination
        destination = null
        if (key != null) watch.act(key, Action.Reply(answer))
    }
    val type = rememberInput("Reply", confirm = "Send", onResult = send)
    val dictate = rememberDictation(type, send)
    var signingOut by remember { mutableStateOf(false) }

    MaterialTheme(colorScheme = WatchColors) {
        AppScaffold {
            CompositionLocalProvider(LocalBusy provides (state.busy || state.refreshing)) {
                val page = state.page
                when {
                    page is Page.Loading -> WatchList(state.notice) { heading(page.label) }
                    page is Page.Login -> {
                        LaunchedEffect(Unit) {
                            destination = null
                            signingOut = false
                        }
                        Login(page, state.notice, watch::signIn)
                    }
                    page is Page.Unavailable -> {
                        LaunchedEffect(Unit) {
                            destination = null
                            signingOut = false
                        }
                        WatchList(primary = PrimaryAction("Watch queue", run = watch::retry)) {
                            heading(page.reason, "Pimote")
                            item { Text("Check Pimote on your phone.") }
                        }
                    }
                    signingOut -> Confirm("Sign out?", "Sign out", cancel = { signingOut = false }) {
                        destination = null
                        signingOut = false
                        watch.signOut()
                    }
                    state.offline || page is Page.Offline -> {
                        val item = (page as? Page.Queue)?.item
                        val message = item?.let { rememberMessage(it.text, it.visuals) }
                        WatchList(state.notice, PrimaryAction("Retry", run = watch::retry)) {
                            if (item == null) {
                                heading("Can’t connect", "Pimote")
                                item { Text("Check Pimote on your phone.") }
                            } else {
                                heading(item.title ?: item.workspace)
                                message?.invoke(this)
                            }
                            command("Sign out", Tone.Quiet) { signingOut = true }
                        }
                    }
                    page is Page.Queue -> Queue(
                        watch, page, state.notice,
                        reply = { key, voice ->
                            destination = key
                            if (voice) dictate() else type()
                        },
                        signOut = { signingOut = true },
                    )
                }
            }
        }
    }
}

@Composable
private fun Login(page: Page.Login, notice: String?, signIn: (String, String) -> Unit) {
    var host by rememberSaveable(page.host) { mutableStateOf(page.host) }
    var profile by rememberSaveable(page.profile) { mutableStateOf(page.profile) }
    val editHost = rememberInput("Server hostname") { host = it }
    val editProfile = rememberInput("Pimote profile") { profile = it }
    val login = PrimaryAction("Sign in", enabled = host.isNotBlank() && profile.isNotBlank()) { signIn(host, profile) }
    WatchList(notice, login) {
        heading("Pimote")
        command("Server", detail = host.ifBlank { "Enter hostname" }, run = editHost)
        command("Profile", detail = profile, run = editProfile)
    }
}

@Composable
private fun Queue(
    watch: Watch,
    page: Page.Queue,
    notice: String?,
    reply: (Decision, Boolean) -> Unit,
    signOut: () -> Unit,
) {
    val current = page.item
    if (current == null) {
        WatchList(notice, PrimaryAction("Refresh", run = watch::retry)) {
            heading("All caught up", "Pimote")
            counts(page.summary, done = false)
            command("Sign out", Tone.Quiet, run = signOut)
        }
        return
    }
    key(current.key) {
        var archiving by remember { mutableStateOf(false) }
        var reading by remember { mutableStateOf(false) }
        var more by remember { mutableStateOf(false) }
        var details by remember { mutableStateOf(false) }
        val act: (Action) -> Unit = { watch.act(current.key, it) }
        when {
            archiving && current.canArchive -> Confirm(
                "Archive session?", "Archive", current.title ?: current.workspace, cancel = { archiving = false },
            ) {
                archiving = false
                act(Action.Archive)
            }
            reading && current.previous != null -> {
                val previous = rememberMessage(current.previous.ifBlank { "No previous message." })
                BackHandler { reading = false }
                WatchList(primary = PrimaryAction("Back") { reading = false }) {
                    heading("Your last message", current.workspace)
                    previous()
                }
            }
            details -> SessionDetailsScreen(current) { details = false }
            more -> {
                BackHandler { more = false }
                WatchList(notice, PrimaryAction("Back") { more = false }) {
                    heading(current.title ?: current.workspace)
                    command("Session details") { details = true }
                    if (current.key.requestId == null && (current.canReply || current.canArchive)) command("Your last message") {
                        reading = true
                        if (current.previous == null) act(Action.Previous)
                    }
                    if (!current.done && current.canArchive) command("Archive session") { archiving = true }
                    command("Sign out", Tone.Quiet, run = signOut)
                }
            }
            else -> key(current.deferred) {
                val message = rememberMessage(current.text, current.visuals)
                val inlineArchive = current.done && current.canArchive
                val primary = when {
                    current.canReply -> null
                    page.hasNext -> PrimaryAction("Next") { act(Action.Next) }
                    inlineArchive -> null
                    current.canPark -> PrimaryAction("Park", gesture = false) { act(Action.Park) }
                    else -> PrimaryAction("Retry", run = watch::retry)
                }
                val markRead = current.readableId?.let { id -> { act(Action.MarkRead(id)) } }
                WatchList(notice, primary, onReadToEnd = markRead) {
                    counts(page.summary, current.done)
                    heading(current.title ?: current.key.sessionId.take(8), current.workspace)
                    message()
                    if (markRead != null) command("Mark read", Tone.Quiet, run = markRead)
                    sessionActions(current, act) { reply(current.key, true) }
                    when {
                        inlineArchive && current.canPark -> item {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                CommandButton("Park", Modifier.weight(0.44f)) { act(Action.Park) }
                                CommandButton("Archive", Modifier.weight(0.56f)) { archiving = true }
                            }
                        }
                        inlineArchive -> command("Archive session") { archiving = true }
                        current.canPark && (current.canReply || page.hasNext) -> command("Park") { act(Action.Park) }
                    }
                    item {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp, androidx.compose.ui.Alignment.CenterHorizontally)) {
                            if (current.canReply) {
                                Tool(R.drawable.ic_keyboard, "Type reply") { reply(current.key, false) }
                                if (page.hasNext) Tool(R.drawable.ic_next, "Next") { act(Action.Next) }
                            }
                            Tool(R.drawable.ic_more, "More actions") { more = true }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Tool(icon: Int, label: String, run: () -> Unit) {
    FilledTonalIconButton(onClick = run, enabled = !LocalBusy.current, modifier = Modifier.size(48.dp)) {
        Icon(painterResource(icon), label, Modifier.size(22.dp))
    }
}

private fun TransformingLazyColumnScope.sessionActions(item: Item, act: (Action) -> Unit, dictate: () -> Unit) {
    if (item.canReply) item {
        ActionButton(PrimaryAction(if (item.options.isEmpty()) "Reply" else "Answer", voice = true, run = dictate))
    }
    if (item.deferred) command("Read more") { act(Action.Expand) }
    item.options.forEachIndexed { index, option ->
        val label = if (option.length > 140) {
            val text = "${index + 1}. $option"
            val ranges = readingRanges(text)
            items(ranges.size) { Text(text.substring(ranges[it]), style = MaterialTheme.typography.bodyLarge) }
            "Choose ${index + 1}"
        } else option
        command(label, Tone.Choice) { act(Action.Choose(index)) }
    }
}

@Composable
private fun Confirm(title: String, label: String, context: String? = null, cancel: () -> Unit, confirm: () -> Unit) {
    BackHandler(onBack = cancel)
    WatchList(primary = PrimaryAction(label, gesture = false, run = confirm)) {
        heading(title, context)
        command("Cancel", run = cancel)
    }
}
