package com.example.webrtc

import android.content.Context
import com.example.core.prefs.TurnConfig
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

object WebRtcConfig {

    fun buildIceServers(turnConfig: TurnConfig): List<PeerConnection.IceServer> {
        val servers = mutableListOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer()
        )
        if (turnConfig.isConfigured) {
            val builder = PeerConnection.IceServer.builder(turnConfig.url)
            if (turnConfig.username.isNotBlank()) {
                builder.setUsername(turnConfig.username)
            }
            if (turnConfig.credential.isNotBlank()) {
                builder.setPassword(turnConfig.credential)
            }
            servers.add(builder.createIceServer())
        }
        return servers
    }

    fun buildRtcConfiguration(turnConfig: TurnConfig): PeerConnection.RTCConfiguration {
        return PeerConnection.RTCConfiguration(buildIceServers(turnConfig)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            iceTransportsType = PeerConnection.IceTransportsType.ALL
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
        }
    }

    @Volatile
    private var webRtcInitialized = false

    fun ensureInitialized(context: Context) {
        if (webRtcInitialized) return
        synchronized(this) {
            if (webRtcInitialized) return
            val options = PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                .setEnableInternalTracer(false)
                .createInitializationOptions()
            PeerConnectionFactory.initialize(options)
            webRtcInitialized = true
        }
    }

    fun createPeerConnectionFactory(
        context: Context,
        eglBase: EglBase
    ): PeerConnectionFactory {
        ensureInitialized(context)
        val encoderFactory = DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, true)
        val decoderFactory = DefaultVideoDecoderFactory(eglBase.eglBaseContext)
        return PeerConnectionFactory.builder()
            .setVideoEncoderFactory(encoderFactory)
            .setVideoDecoderFactory(decoderFactory)
            .createPeerConnectionFactory()
    }

    fun defaultSdpConstraints(): MediaConstraints = MediaConstraints().apply {
        mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "true"))
        mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "false"))
    }
}

open class SimpleSdpObserver : SdpObserver {
    override fun onCreateSuccess(sdp: SessionDescription?) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(error: String?) {}
    override fun onSetFailure(error: String?) {}
}
