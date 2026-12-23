declare module 'music-tempo' {
  class MusicTempo {
    constructor(data: number[] | Float32Array, options?: Record<string, unknown>);
    tempo: number;
    beatInterval: number;
    beats: number[];
    beatIntervals: number[];
  }
  export default MusicTempo;
}
