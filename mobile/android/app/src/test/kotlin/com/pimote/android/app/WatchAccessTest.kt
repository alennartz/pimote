package com.pimote.android.app

import android.app.Application
import com.pimote.android.auth.ManagedOAuth.Credentials
import com.pimote.android.auth.WatchAccess
import com.pimote.android.settings.Settings
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class WatchAccessTest {
    private val phone = Settings.Config("https://work.test:8443", user = "alex", id = "work", oauth = true)
    private val watch = WatchAccess(phone.id, phone.pimoteOrigin, phone.user, "old")

    @Test fun pairedWatchCanRenewOnlyTheSelectedAccount() = runTest {
        val request = WatchAccess.parse(watch.request())
        val reply = watchAccessReply(request, { phone }) { server, rejected ->
            assertEquals(phone, server)
            assertEquals("old", rejected)
            Credentials("work.test:8443", server.user, "new", 123456L)
        }
        val received = requireNotNull(watch.credentials(reply))
        assertEquals("new", received.token)
        assertEquals("work.test:8443", received.host)
        assertEquals("alex", received.profile)
        assertEquals(123456L, received.expiresAt)

        for (other in listOf(null, phone.copy(user = "other"), phone.copy(id = "other"),
            phone.copy(pimoteOrigin = "https://work.test"), phone.copy(oauth = false), phone.copy(signedOut = true))) {
            val denied = watchAccessReply(request, { other }) { _, _ -> error("Unexpected credential lookup") }
            assertNull(watch.credentials(denied))
        }
    }

    @Test fun signingOutOrSwitchingDuringRefreshDoesNotReleaseTheToken() = runTest {
        var current = phone
        val reply = watchAccessReply(watch, { current }) { _, _ ->
            current = phone.copy(signedOut = true)
            Credentials("work.test:8443", phone.user, "late")
        }
        assertNull(watch.credentials(reply))
    }
}
