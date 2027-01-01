import React from "react";
import { AbsoluteFill, Composition, Sequence, Still } from "remotion";
import { Scene1Hook } from "./scenes/Scene1Hook";
import { Scene2Flow } from "./scenes/Scene2Flow";
import { Scene3Firewall } from "./scenes/Scene3Firewall";
import { Scene4OnChain } from "./scenes/Scene4OnChain";
import { Scene5ProofCTA } from "./scenes/Scene5ProofCTA";
import { Thumbnail } from "./scenes/Thumbnail";
import { COLORS, LAYOUT, SCENES } from "./theme";

const Pay402Demo: React.FC = () => {
  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.bg }}>
      <Sequence from={SCENES.s1Start} durationInFrames={SCENES.s1Dur}>
        <Scene1Hook />
      </Sequence>
      <Sequence from={SCENES.s2Start} durationInFrames={SCENES.s2Dur}>
        <Scene2Flow />
      </Sequence>
      <Sequence from={SCENES.s3Start} durationInFrames={SCENES.s3Dur}>
        <Scene3Firewall />
      </Sequence>
      <Sequence from={SCENES.s4Start} durationInFrames={SCENES.s4Dur}>
        <Scene4OnChain />
      </Sequence>
      <Sequence from={SCENES.s5Start} durationInFrames={SCENES.s5Dur}>
        <Scene5ProofCTA />
      </Sequence>
    </AbsoluteFill>
  );
};

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="Pay402Demo"
        component={Pay402Demo}
        durationInFrames={LAYOUT.durationInFrames}
        fps={LAYOUT.fps}
        width={LAYOUT.width}
        height={LAYOUT.height}
      />
      <Still
        id="Pay402Thumbnail"
        component={Thumbnail}
        width={LAYOUT.width}
        height={LAYOUT.height}
      />
    </>
  );
};

