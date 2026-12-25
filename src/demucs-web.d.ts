declare module 'demucs-web' {
  export const CONSTANTS: {
    SAMPLE_RATE: number;
    TRAINING_SAMPLES: number;
    SEGMENT_OVERLAP: number;
    TRACKS: string[];
  };

  export type StereoStem = {
    left: Float32Array;
    right: Float32Array;
  };

  export type SeparationResult = {
    drums: StereoStem;
    bass: StereoStem;
    other: StereoStem;
    vocals: StereoStem;
  };

  export class DemucsProcessor {
    constructor(options: {
      ort: unknown;
      sessionOptions?: Record<string, unknown>;
      onDownloadProgress?: (loaded: number, total: number) => void;
    });
    loadModel(pathOrBuffer: string | ArrayBuffer): Promise<unknown>;
    separate(left: Float32Array, right: Float32Array): Promise<SeparationResult>;
  }
}
