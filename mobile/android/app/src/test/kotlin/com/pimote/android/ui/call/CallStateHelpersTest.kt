package com.pimote.android.ui.call

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class CallStateHelpersTest {
    @Test
    fun `formatCallDuration zero`() {
        assertEquals("00:00", formatCallDuration(0L))
    }

    @Test
    fun `formatCallDuration 75 seconds`() {
        assertEquals("01:15", formatCallDuration(75L))
    }

    @Test
    fun `formatCallDuration 3661 seconds`() {
        assertEquals("61:01", formatCallDuration(3661L))
    }
}
