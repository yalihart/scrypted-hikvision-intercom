INVITE sip:10010110001@192.168.1.50:5061 SIP/2.0
Via: SIP/2.0/UDP 192.168.1.20:5065;rport;branch=z9hG4bK-fixture-invite
From: "OUTDOOR STATION"<sip:10010100000@192.168.1.20>;tag=3867552524
To: <sip:10010110001@192.168.1.50:5061>
Call-ID: 3633234321@192.168.1.20
CSeq: 1 INVITE
Contact: <sip:10010100000@192.168.1.20:5065>
User-Agent: HKVS/2.0.0
Content-Type: application/sdp
Max-Forwards: 70
Content-Length: 0

v=0
o=TEST00001 0 0 IN IP4 192.168.1.20
s=Talk session
c=IN IP4 192.168.1.20
t=0 0
a=doorFloor:0
a=responseType:0
a=doorType:0
a=isSpecialType:0
a=isConfirm:0
a=version:V2.0.0
a=lockNum:2
a=isCall:1
m=audio 9654 RTP/AVP 98 115 0 8 103 104 100
a=rtpmap:98 G7221/16000
a=rtpmap:115 OPUS/16000
a=rtpmap:0 PCMU/8000
a=rtpmap:8 PCMA/8000
a=rtpmap:103 G726-32/8000
a=rtpmap:104 MP4A-LATM/16000
a=rtpmap:100 MP4A-LATM/16000
a=sendrecv
m=video 9856 RTP/AVP 96
a=rtpmap:96 H264/90000
a=fmtp:96 profile-level-id=42801F;packetization-mode=1
a=sendrecv
