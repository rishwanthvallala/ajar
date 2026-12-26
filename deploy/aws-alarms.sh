#!/usr/bin/env bash
# Once, by hand: AWS mails somebody when the box sends far more than it ever
# does, which is the account's credits going, or when AWS finds the box itself
# not well. Read it, then:
#
#     ./deploy/aws-alarms.sh you@example.com     run again any time, it changes nothing twice
#
# With the AWS profile `personal` (AWS_PROFILE to change it). It makes, in
# ap-south-1, all of it inside what CloudWatch and SNS give for nothing (ten
# alarms, a thousand mails a month):
#
#   - the topic ajar-alarms, and that address on it. AWS sends a mail with a
#     link to press; until it is pressed, nothing is sent.
#   - the alarm ajar-sending-too-much: over 5 GB out in an hour. The busiest
#     hour of 12–26 December was 1.9, and the next 1.4. At 5 GB an hour a day
#     is 120 GB, about 13 of the account's dollars, so it is heard of while
#     there is time (docs/dev/security.md, "At the edge").
#   - the alarm ajar-box-not-well: AWS's own checks of the box, or of what it
#     runs on, failing for three minutes.
#
# To undo it: delete the two alarms and the topic, by those names.
set -euo pipefail

TO="${1:-}"
case "$TO" in ?*@?*.?*) ;; *) echo "usage: $0 <the address to mail>" >&2; exit 1 ;; esac
REGION=ap-south-1
INSTANCE=i-0ffebdae47c7b633d
aws() { command aws --profile "${AWS_PROFILE:-personal}" --region "$REGION" --output text "$@"; }

topic=$(aws sns create-topic --name ajar-alarms --query TopicArn)
there=$(aws sns list-subscriptions-by-topic --topic-arn "$topic" --query "Subscriptions[?Endpoint=='$TO'].SubscriptionArn")
case "$there" in
    "" | None)
        aws sns subscribe --topic-arn "$topic" --protocol email --notification-endpoint "$TO" >/dev/null
        echo "  asked AWS to mail $TO: press the link in the mail it has just sent" ;;
    PendingConfirmation) echo "  $TO has not pressed the link in AWS's mail yet; until then nothing is sent" ;;
    *) echo "  $TO is mailed already" ;;
esac

# alarm <name> <metric> <statistic> <seconds> <periods> <threshold> <what it means>
alarm() {
    aws cloudwatch put-metric-alarm --alarm-name "$1" --alarm-description "$7" \
        --namespace AWS/EC2 --metric-name "$2" --dimensions "Name=InstanceId,Value=$INSTANCE" \
        --statistic "$3" --period "$4" --evaluation-periods "$5" --threshold "$6" \
        --comparison-operator GreaterThanThreshold --treat-missing-data notBreaching \
        --alarm-actions "$topic" --ok-actions "$topic"
    echo "  $1: $7"
}
alarm ajar-sending-too-much NetworkOut Sum 3600 1 5000000000 "the box sent over 5 GB in an hour"
alarm ajar-box-not-well StatusCheckFailed Maximum 60 3 0 "AWS's checks of the box have failed for three minutes"
