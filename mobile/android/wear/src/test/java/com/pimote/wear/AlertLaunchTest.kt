package com.pimote.wear

import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.lifecycle.ViewModelProvider
import com.pimote.android.auth.ManagedOAuth.Credentials
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
class AlertLaunchTest {
    private val account = "8da2cd218d5d476aa571554c09b1223526b49de8965b658110800c984d563cfa"
    private val app get() = RuntimeEnvironment.getApplication()
    private val scheme get() = if (app.packageName.endsWith(".debug")) "pimote-android-debug" else "pimote-android"
    private val link get() = "$scheme://conversation?account=$account&conversationId=peer%2Fconversation&kind=interaction&notificationId=24"
    private fun view(link: String) = Intent(Intent.ACTION_VIEW, Uri.parse(link)).addCategory(Intent.CATEGORY_BROWSABLE)

    @Test fun destinationMatchesOnlyTheSignedInServerAndProfile() {
        val alert = requireNotNull(ConversationAlert.parse(Uri.parse(link)))
        assertEquals("peer/conversation", alert.conversationId)
        assertTrue(alert.matches(Credentials("example.org", "alex", "watch-token")))
        assertTrue(alert.matches(Credentials("example.org", "alex", null)))
        assertFalse(alert.matches(Credentials("example.org:8443", "alex", null)))
        assertNull(ConversationAlert.parse(Uri.parse(link.replace("$scheme:", "pimote:"))))
        assertFalse(alert.matches(Credentials("example.org", "sam", "watch-token")))
        assertFalse(alert.matches(Credentials("other.example.org", "alex", "watch-token")))
        assertNull(ConversationAlert.parse(Uri.parse("$link&conversationId=other")))
        assertNull(ConversationAlert.parse(Uri.parse(link.replace("interaction", "download"))))
    }

    @Test fun coldAndWarmLinksDoNotFallBackToLoginOrAnUnrelatedQueue() {
        assertEquals(MainActivity::class.java.name, view(link).resolveActivity(app.packageManager)?.className)
        val activity = Robolectric.buildActivity(MainActivity::class.java, view(link)).setup()
        try {
            val watch = ViewModelProvider(activity.get())[WatchModel::class.java]
            fun result(): Page = runBlocking {
                withTimeout(5_000) {
                    while (watch.state.value.page is Page.Loading) {
                        shadowOf(Looper.getMainLooper()).idle()
                        delay(10)
                    }
                    watch.state.value.page
                }
            }
            val signedOut = result()
            assertTrue(signedOut is Page.Unavailable)
            activity.newIntent(view("$link&requestId=forged"))
            val malformed = result()
            assertTrue(malformed is Page.Unavailable)
            assertNotEquals(signedOut, malformed)
            watch.retry()
            assertTrue(result() is Page.Setup)
        } finally {
            activity.pause().stop().destroy()
        }
    }
}
