import sys
import os

def check_and_fix_mkv(file_path: str, replace_in_place: bool = True):
    """
    Checks if an MKV file's primary SeekHead points directly to the Cues (seek index).
    If it is unseekable for ExoPlayer/Android, it repairs the SeekHead in-place without re-encoding.
    """
    if not os.path.exists(file_path):
        print(f"Error: File '{file_path}' does not exist.")
        return False

    size = os.path.getsize(file_path)
    print(f"Inspecting '{os.path.basename(file_path)}' ({size / (1024*1024):.2f} MB)...")

    CUES_ID = b'\x1c\x53\xbb\x6b'
    SEEKHEAD_ID = b'\x11\x4d\x9b\x74'
    SEGMENT_ID = b'\x18\x53\x80\x67'

    with open(file_path, "r+b") as f:
        header = f.read(65536)
        seg_idx = header.find(SEGMENT_ID)
        if seg_idx == -1:
            print("Not a valid Matroska (MKV) file: Segment not found.")
            return False

        # Parse segment data offset
        first = header[seg_idx + 4]
        mask = 0x80
        length = 1
        while mask and not (first & mask):
            mask >>= 1
            length += 1
        segment_data_start = seg_idx + 4 + length

        # Check SeekHead
        seekhead_idx = header.find(SEEKHEAD_ID, seg_idx)
        if seekhead_idx == -1:
            print("No SeekHead found in header.")
            return False

        # Scan for Cues in the file
        # Check last 10 MB first (where Cues are usually placed)
        f.seek(max(0, size - 10 * 1024 * 1024))
        tail = f.read()
        cues_idx_in_tail = tail.rfind(CUES_ID)
        cues_abs_pos = None

        if cues_idx_in_tail != -1:
            cues_abs_pos = max(0, size - 10 * 1024 * 1024) + cues_idx_in_tail
        else:
            # Fallback scan entire file
            print("Scanning for Cues...")
            f.seek(0)
            offset = 0
            while True:
                chunk = f.read(4 * 1024 * 1024)
                if not chunk:
                    break
                idx = chunk.find(CUES_ID)
                if idx != -1:
                    cues_abs_pos = offset + idx
                    break
                offset += len(chunk)
                if offset < size:
                    f.seek(f.tell() - 4)
                    offset -= 4

        if cues_abs_pos is None:
            print("RESULT: File has NO Cues (seek index). Needs full remux with ffmpeg/mkvmerge.")
            return False

        cues_rel_pos = cues_abs_pos - segment_data_start
        print(f"Cues element located at byte {cues_abs_pos} (relative to segment: {cues_rel_pos} / {hex(cues_rel_pos)})")

        # Check if primary SeekHead already points directly to Cues
        f.seek(seekhead_idx)
        sh_data = f.read(512)
        cues_seek_pattern = b'\x53\xab\x84\x1c\x53\xbb\x6b'
        if cues_seek_pattern in sh_data:
            print("RESULT: Primary SeekHead ALREADY points directly to Cues. File is seekable!")
            return True

        # Unseekable in ExoPlayer due to nested/chained SeekHeads!
        print("RESULT: Primary SeekHead does NOT point to Cues (causing snap to 0 in ExoPlayer/Google Photos).")
        if not replace_in_place:
            print("Fix requested without in-place replacement.")
            return False

        print("Fixing in-place...")
        # Find the first Seek entry in primary SeekHead: 0x4D 0xBB
        seek_entry_idx = sh_data.find(b'\x4d\xbb')
        if seek_entry_idx == -1:
            print("Could not find Seek entry in SeekHead.")
            return False

        # Craft direct Seek entry pointing to Cues
        pos_bytes = cues_rel_pos.to_bytes(4, byteorder='big')
        new_entry = b'\x53\xab\x84\x1c\x53\xbb\x6b\x53\xac\x84' + pos_bytes

        # Write directly into the file at the exact position
        target_pos = seekhead_idx + seek_entry_idx + 4 # after 4dbb and length
        f.seek(target_pos)
        f.write(new_entry)
        f.flush()
        print("SUCCESS! File fixed in-place. Primary SeekHead now points directly to Cues.")
        return True

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python fix_mkv_seeking.py <path_to_video.mkv>")
        sys.exit(1)
    check_and_fix_mkv(sys.argv[1])
