package com.pimote.android.app

import android.content.ComponentName
import android.content.IntentFilter
import android.net.Uri
import android.os.Binder
import android.os.Looper
import android.support.customtabs.ICustomTabsService
import androidx.activity.ComponentActivity
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.TrustedWebUtils
import androidx.lifecycle.lifecycleScope
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.async
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = PimoteApp::class, sdk = [35])
class TrustedBrowserTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val service = mockk<ICustomTabsService>()
    private val origin = Uri.parse("https://pimote.example")

    @Before
    fun connectBrowser() {
        val browser = ComponentName("com.android.chrome", "BrowserService")
        val packages = shadowOf(app.packageManager)
        packages.addServiceIfNotPresent(browser)
        packages.addIntentFilterForService(browser, IntentFilter(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION).apply {
            addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
        })
        val binder = Binder().apply { attachInterface(service, ICustomTabsService.DESCRIPTOR) }
        every { service.asBinder() } returns binder
        every { service.warmup(any()) } returns true
        every { service.newSession(any()) } returns true
        every { service.validateRelationship(any(), any(), any(), any()) } returns true
        shadowOf(app).setComponentNameAndServiceForBindService(browser, binder)
    }

    @Test
    fun `a session opens as a trusted web activity without waiting for a relationship callback`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val url = Uri.parse("$origin/?sessionId=abc&workspacePath=example")
        activity.lifecycleScope.async { activity.openTrustedWebActivity(url) }
        shadowOf(Looper.getMainLooper()).idle()

        val launch = shadowOf(app).nextStartedActivity
        assertEquals(url, launch.data)
        assertTrue(launch.getBooleanExtra(TrustedWebUtils.EXTRA_LAUNCH_AS_TRUSTED_WEB_ACTIVITY, false))
        verify(exactly = 0) { service.validateRelationship(any(), any(), any(), any()) }
    }

    @Test
    fun `shared files stay on the phone while the browser has not verified the recipient`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val share = activity.lifecycleScope.async {
            activity.openTrustedWebActivity(origin, listOf(Uri.parse("content://photos/private.png")))
        }
        shadowOf(Looper.getMainLooper()).idle()

        verify { service.validateRelationship(any(), CustomTabsService.RELATION_HANDLE_ALL_URLS, origin, any()) }
        assertTrue(share.isActive)
        assertNull(shadowOf(app).nextStartedActivity)
        share.cancel()
    }
}
