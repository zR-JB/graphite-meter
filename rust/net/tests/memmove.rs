use std::hint::black_box;

#[test]
fn a_copy_within_a_buffer_moves_the_bytes_at_every_overlap() {
    let pattern: Vec<u8> = (0..=255).cycle().take(200).collect();
    for len in 0..=68 {
        for from in 60..=68 {
            for to in 0..=132 {
                let mut expected = pattern.clone();
                expected.splice(to..to + len, pattern[from..from + len].iter().copied());
                let mut moved = pattern.clone();
                moved.copy_within(black_box(from..from + len), black_box(to));
                assert_eq!(moved, expected, "{len} bytes from {from} to {to}");
            }
        }
    }
}
