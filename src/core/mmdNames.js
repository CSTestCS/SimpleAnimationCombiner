// Standard MikuMikuDance bone names mapped to English names used by other rigs.

// Standard MMD bone names → names that normalise like other rigs' (Mixamo, Unreal, …).
const MMD_SIDED = {
  '肩': 'shoulder', '腕': 'arm', 'ひじ': 'forearm', '手首': 'hand',
  '足': 'upleg', 'ひざ': 'leg', '足首': 'foot', 'つま先': 'toebase', '目': 'eye',
  '親指0': 'handthumb1', '親指1': 'handthumb2', '親指2': 'handthumb3',
  '人指1': 'handindex1', '人指2': 'handindex2', '人指3': 'handindex3',
  '中指1': 'handmiddle1', '中指2': 'handmiddle2', '中指3': 'handmiddle3',
  '薬指1': 'handring1', '薬指2': 'handring2', '薬指3': 'handring3',
  '小指1': 'handpinky1', '小指2': 'handpinky2', '小指3': 'handpinky3',
};
const MMD_CENTER = {
  '下半身': 'hips', '上半身': 'spine', '上半身2': 'spine1', '上半身3': 'spine2', '首': 'neck', '頭': 'head',
};

/** English equivalent of a standard MMD bone name, or null. */
export function mmdBoneToEnglish(name) {
  const s = String(name).trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (MMD_CENTER[s]) return MMD_CENTER[s];
  const side = s[0] === '左' ? 'l' : s[0] === '右' ? 'r' : null;
  if (side && MMD_SIDED[s.slice(1)]) return side + MMD_SIDED[s.slice(1)];
  return null;
}
