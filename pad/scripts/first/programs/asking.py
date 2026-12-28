name = input("What is your name? ")
age = int(input("How old are you? "))
print(f"Hello {name}, next year you will be {age + 1}")
while True:
    guess = input("Guess: ").strip().lower()
    if not guess: continue
    if guess == "quit": break
    print("You said", guess)
import sys
for line in sys.stdin: print("rest:", line.rstrip())
try: input()
except EOFError: print("no more")
sys.exit(3)
